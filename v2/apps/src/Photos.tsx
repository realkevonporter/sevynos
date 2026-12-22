// SevynOS Photos — the real Photos app (redesign build, REPORT.md §7).
//
// Replaces the App.tsx PhotosViewer placeholder (a counter printing
// "N photos"). Library / Albums / Memories + search + a first-class
// viewer, on the Files grid language (96x108 cells, 12px pitch).
// Photos are sovereign local files in /data — no cloud sync silo.
//
// What this build does NOT do (honest gaps, see NOTES.md):
//   - The shared image-decode.h (B1d #392 + M2) decodes PNG + JPEG
//     + WebP, so PNG/JPEG/WebP tiles and viewer frames render the
//     photo. GIF still has no decoder, so those tiles and viewer
//     frames render as honest type tiles until M3 lands.
//   - Dates come from file NAMES (`sevyn files list` prints no
//     mtime); dateless photos group under "Undated", never faked.
//   - Date headers scroll with the content: the renderer exposes
//     no scroll offset to apps, so sticky headers need renderer
//     support (follow-up, not faked here).
//   - Rounded image corners: the renderer carries borderRadius on
//     the image op but Painter::blitRgba ignores it, so thumbs
//     paint square-cornered in v1. The radius styles stay in place
//     — they take effect when the painter gains rounded blit.
//   - Edit has no backend (no image editor exists): the button
//     says so instead of opening a fake editor.
//   - Search has no People/Places tagging backend: those pills
//     say so; search matches file names, dates, and media types.

import * as React from "react";
import { View, Text, Image, Pressable, ScrollView, TextInput } from "./host";
import {
  getSurfaceSizeSnapshot,
  setAppKeyHandler,
  subscribeSurfaceSize,
} from "../../rn/renderer/sevyn-renderer";
import { runCli } from "./cli";
import { getOpenFile, subscribeOpenFile } from "./open-file";
import { resolveAccent, selectionTint, tokens, typeStyle, useTheme } from "./theme";
import { VectorIcon } from "./vector-icon";
import {
  DATA_DIR,
  LIBRARY_FILE,
  PHOTOS_DIR,
  PICTURES_DIR,
  SCAN_MAX_DEPTH,
  SCAN_MAX_FILES,
  SCAN_MAX_LIST_CALLS,
  SEARCH_COLUMNS,
  albumCover,
  albumPhotos,
  createAlbum,
  emptyLibraryState,
  extensionOf,
  gridCellRect,
  gridColumns,
  gridGeometry,
  gridRows,
  gridWrapperHeight,
  groupPhotosByDay,
  isDecodableName,
  isImageName,
  isVideoName,
  memoriesFor,
  parseLibraryState,
  parsePhotoDate,
  quoteArg,
  searchCellWidth,
  searchPhotos,
  serializeLibraryState,
  smartAlbums,
  sortPhotosNewestFirst,
  toggleFavourite,
  type Album,
  type Density,
  type GridGeometry,
  type LibraryState,
  type Memory,
  type PhotoFile,
  type SmartAlbum,
} from "./photos-lib";

type ViewName = "library" | "albums" | "album" | "memories" | "search";

type SearchFilter =
  | { kind: "month"; key: string; label: string }
  | { kind: "media"; media: "photos" | "videos" | "screenshots"; label: string }
  | null;

/** Linux keycodes (evdev) — the renderer's handleKey map. */
const KEY_ESCAPE = 1;
const KEY_LEFT = 105;
const KEY_RIGHT = 106;
const KEY_DELETE = 111;

/** The viewer chrome hides after this long with no interaction. */
const CHROME_HIDE_MS = 3000;
/** The slideshow advances on this cadence. */
const SLIDESHOW_MS = 4000;

function dirOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : "/";
}

function baseOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/**
 * The photo library, scanned synchronously at mount (the Camera /
 * Files pattern — runCli at mount, never a blank window on a
 * throw). Roots: /data/photos and /data/Pictures (where `sevyn
 * screenshot` saves — gap unit 23), recursive to SCAN_MAX_DEPTH,
 * plus /data top-level files only — every other /data subdir is
 * another app's store, not the photo library. Bounded by call +
 * file caps so a huge /data cannot hang the mount.
 */
function scanPhotos(): PhotoFile[] {
  const found = new Map<string, PhotoFile>();
  let calls = 0;
  const listDir = (dir: string, depth: number): void => {
    if (calls >= SCAN_MAX_LIST_CALLS || found.size >= SCAN_MAX_FILES) return;
    calls++;
    let code: number;
    let out: string;
    try {
      ({ code, out } = runCli("sevyn files list " + dir));
    } catch {
      return;
    }
    if (code !== 0) return;
    for (const line of out.split("\n")) {
      if (line.startsWith("f ")) {
        const name = line.slice(2);
        if (!isImageName(name) && !isVideoName(name)) continue;
        const path = dir + "/" + name;
        if (!found.has(path)) found.set(path, { name, path });
      } else if (line.startsWith("d ") && depth < SCAN_MAX_DEPTH) {
        const name = line.slice(2);
        if (name.startsWith(".")) continue;
        listDir(dir + "/" + name, depth + 1);
      }
    }
  };
  try {
    listDir(PHOTOS_DIR, 0);
    listDir(PICTURES_DIR, 0);
    // Depth == max: lists /data's files, never recurses into it.
    listDir(DATA_DIR, SCAN_MAX_DEPTH);
  } catch (e) {
    Sevyn.log("PHOTOS scan failed: " + (e instanceof Error ? e.message : String(e)));
    return [];
  }
  return sortPhotosNewestFirst([...found.values()]);
}

/** The persisted favourites + user albums, or the empty state. */
function loadLibraryState(): LibraryState {
  try {
    const { code, out } = runCli("sevyn files cat " + quoteArg(LIBRARY_FILE));
    if (code !== 0) return emptyLibraryState();
    return parseLibraryState(out);
  } catch (e) {
    Sevyn.log(
      "PHOTOS library read failed: " + (e instanceof Error ? e.message : String(e)),
    );
    return emptyLibraryState();
  }
}

/** Persist favourites + albums (Terminal's `files write` pattern). */
function persistLibraryState(next: LibraryState): boolean {
  try {
    runCli("sevyn files mkdir " + PHOTOS_DIR);
    const { code } = runCli(
      "sevyn files write " +
        quoteArg(LIBRARY_FILE) +
        " " +
        quoteArg(serializeLibraryState(next)),
    );
    return code === 0;
  } catch {
    return false;
  }
}

function applySearchFilter(list: PhotoFile[], filter: SearchFilter): PhotoFile[] {
  if (!filter) return list;
  if (filter.kind === "month") {
    return list.filter((p) => {
      const d = parsePhotoDate(p.name);
      return d !== null && d.year + "-" + String(d.month).padStart(2, "0") === filter.key;
    });
  }
  if (filter.media === "photos") return list.filter((p) => isImageName(p.name));
  if (filter.media === "videos") return list.filter((p) => isVideoName(p.name));
  return list.filter((p) => p.name.toLowerCase().indexOf("screenshot") >= 0);
}

export function Photos(): React.ReactElement {
  const { mode, colors, accent, accentFill } = useTheme();
  const surfaceSize = React.useSyncExternalStore(
    subscribeSurfaceSize,
    getSurfaceSizeSnapshot,
  );
  const [photos, setPhotos] = React.useState<PhotoFile[]>(() => scanPhotos());
  const [lib, setLib] = React.useState<LibraryState>(() => loadLibraryState());
  const [view, setView] = React.useState<ViewName>("library");
  const [albumId, setAlbumId] = React.useState<string | null>(null);
  const [query, setQuery] = React.useState("");
  const [searchFilter, setSearchFilter] = React.useState<SearchFilter>(null);
  const [searchNote, setSearchNote] = React.useState<string | null>(null);
  const [datesOpen, setDatesOpen] = React.useState(false);
  const [mediaOpen, setMediaOpen] = React.useState(false);
  const [density, setDensity] = React.useState<Density>("comfortable");
  const [selecting, setSelecting] = React.useState(false);
  const [selected, setSelected] = React.useState<string[]>([]);
  const [viewerIndex, setViewerIndex] = React.useState<number | null>(null);
  const [viewerPhotos, setViewerPhotos] = React.useState<PhotoFile[]>([]);
  const [metaOpen, setMetaOpen] = React.useState(false);
  const [chromeHidden, setChromeHidden] = React.useState(false);
  const [slideshow, setSlideshow] = React.useState(false);
  const [status, setStatus] = React.useState("");
  const [confirmDelete, setConfirmDelete] = React.useState<"selection" | "viewer" | null>(
    null,
  );
  const [showAddToAlbum, setShowAddToAlbum] = React.useState(false);
  const [newAlbumName, setNewAlbumName] = React.useState("");
  const [showNewAlbum, setShowNewAlbum] = React.useState(false);
  const [renaming, setRenaming] = React.useState(false);
  const [renameName, setRenameName] = React.useState("");
  const [confirmAlbumDelete, setConfirmAlbumDelete] = React.useState(false);
  const [viewerNote, setViewerNote] = React.useState<string | null>(null);

  const photosRef = React.useRef(photos);
  React.useEffect(() => {
    photosRef.current = photos;
  });
  const chromeTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const pokeChrome = React.useCallback(() => {
    setChromeHidden(false);
    if (chromeTimer.current) clearTimeout(chromeTimer.current);
    chromeTimer.current = setTimeout(() => setChromeHidden(true), CHROME_HIDE_MS);
  }, []);

  const openViewer = React.useCallback(
    (list: PhotoFile[], index: number, slide: boolean) => {
      setViewerPhotos(list);
      setViewerIndex(index);
      setSlideshow(slide);
      setMetaOpen(false);
      setChromeHidden(false);
      setConfirmDelete(null);
      setViewerNote(null);
      pokeChrome();
    },
    [pokeChrome],
  );

  const closeViewer = React.useCallback(() => {
    setViewerIndex(null);
    setSlideshow(false);
    setMetaOpen(false);
    setConfirmDelete(null);
    setViewerNote(null);
    if (chromeTimer.current) clearTimeout(chromeTimer.current);
  }, []);

  const stepViewer = React.useCallback(
    (d: number) => {
      setViewerIndex((i) => {
        if (i === null || viewerPhotos.length === 0) return i;
        return (i + d + viewerPhotos.length) % viewerPhotos.length;
      });
      pokeChrome();
    },
    [viewerPhotos.length, pokeChrome],
  );

  // A file delivered by open-with (fresh launch or already-running):
  // open it in the viewer at its place in the library, or alone
  // when it lives outside the scanned roots.
  React.useEffect(() => {
    const openDelivered = (path: string): void => {
      const name = baseOf(path);
      if (!isImageName(name) && !isVideoName(name)) return;
      const list = photosRef.current;
      const idx = list.findIndex((p) => p.path === path);
      if (idx >= 0) openViewer(list, idx, false);
      else openViewer([{ name, path }], 0, false);
    };
    const initial = getOpenFile();
    if (initial) openDelivered(initial);
    subscribeOpenFile((p) => openDelivered(p));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Viewer chrome auto-hides while the viewer is open; the
  // slideshow advances on its own cadence while it runs.
  React.useEffect(() => {
    if (viewerIndex === null) return;
    pokeChrome();
    return () => {
      if (chromeTimer.current) clearTimeout(chromeTimer.current);
    };
  }, [viewerIndex, pokeChrome]);
  React.useEffect(() => {
    if (viewerIndex === null || !slideshow) return;
    const t = setTimeout(() => stepViewer(1), SLIDESHOW_MS);
    return () => clearTimeout(t);
  }, [viewerIndex, slideshow, viewerPhotos, stepViewer]);

  // Keyboard navigation (report §7): ←/→ step, Esc closes (or
  // exits the slideshow / metadata drawer first), Delete asks to
  // trash. The app key-handler slot (sevyn-renderer,
  // setAppKeyHandler — the Browser's app-shortcut slot, one slot,
  // last registration wins, unregistered on unmount) is offered
  // each pressed key after the focused TextInput had its chance:
  // in the viewer no input is focused, so the handler owns every
  // key; in search, Esc reaches it only when the search field is
  // not focused (a focused field blurs on Esc first).
  React.useEffect(() => {
    if (viewerIndex === null && view !== "search") {
      setAppKeyHandler(null);
      return;
    }
    const handler = (ev: { key: number; pressed: boolean }): boolean => {
      if (!ev.pressed) return false;
      if (viewerIndex !== null) {
        if (ev.key === KEY_LEFT) {
          stepViewer(-1);
          return true;
        }
        if (ev.key === KEY_RIGHT) {
          stepViewer(1);
          return true;
        }
        if (ev.key === KEY_DELETE) {
          setConfirmDelete("viewer");
          pokeChrome();
          return true;
        }
        if (ev.key === KEY_ESCAPE) {
          if (slideshow) {
            setSlideshow(false);
            return true;
          }
          if (metaOpen) {
            setMetaOpen(false);
            return true;
          }
          closeViewer();
          return true;
        }
        return true;
      }
      if (ev.key === KEY_ESCAPE) {
        if (query !== "") {
          setQuery("");
          return true;
        }
        setView("library");
        return true;
      }
      return false;
    };
    setAppKeyHandler(handler);
    return () => setAppKeyHandler(null);
  }, [
    viewerIndex,
    view,
    query,
    slideshow,
    metaOpen,
    stepViewer,
    pokeChrome,
    closeViewer,
  ]);

  // --- derived data ---

  const groups = groupPhotosByDay(photos);
  const smart = smartAlbums(photos, lib.favourites);
  const memories = memoriesFor(photos);
  const byPath = new Map(photos.map((p) => [p.path, p]));
  const searchResults = applySearchFilter(searchPhotos(photos, query), searchFilter);
  const g = gridGeometry(density);
  const columns = gridColumns(surfaceSize.width, g);
  const selectionFill = selectionTint(accent, mode, tokens.files.selectionAlpha[mode]);
  const dangerText =
    mode === "light" ? tokens.color.danger.textLight : tokens.color.danger.textDark;
  const accentText = resolveAccent(accent, mode).text;

  const currentAlbum:
    { kind: "smart"; album: SmartAlbum } | { kind: "user"; album: Album } | null =
    albumId === null
      ? null
      : albumId.startsWith("smart:")
        ? (() => {
            const found = smart.find((a) => "smart:" + a.id === albumId);
            return found ? { kind: "smart" as const, album: found } : null;
          })()
        : (() => {
            const found = lib.albums.find((a) => a.id === albumId);
            return found ? { kind: "user" as const, album: found } : null;
          })();
  const currentAlbumPhotos: PhotoFile[] =
    currentAlbum === null
      ? []
      : currentAlbum.kind === "smart"
        ? currentAlbum.album.photos
        : albumPhotos(currentAlbum.album, byPath);

  // --- actions ---

  const saveLib = (next: LibraryState): boolean => {
    if (persistLibraryState(next)) {
      setLib(next);
      return true;
    }
    setStatus("Could not save — the change was not kept.");
    return false;
  };

  const toggleFavouritePath = (path: string): void => {
    const next: LibraryState = {
      ...lib,
      favourites: toggleFavourite(lib.favourites, path),
    };
    saveLib(next);
  };

  const deletePhotos = (paths: string[]): void => {
    const failed: string[] = [];
    for (const p of paths) {
      try {
        const { code } = runCli("sevyn files delete " + quoteArg(p));
        if (code !== 0) failed.push(p);
      } catch {
        failed.push(p);
      }
    }
    const gone = new Set(paths.filter((p) => failed.indexOf(p) < 0));
    if (gone.size === 0) {
      setStatus("Could not delete.");
      return;
    }
    setPhotos((prev) => prev.filter((p) => !gone.has(p.path)));
    const next: LibraryState = {
      favourites: lib.favourites.filter((f) => !gone.has(f)),
      albums: lib.albums.map((a) => ({
        ...a,
        photos: a.photos.filter((x) => !gone.has(x)),
        cover: a.cover !== null && gone.has(a.cover) ? null : a.cover,
      })),
    };
    saveLib(next);
    setSelected((prev) => prev.filter((p) => !gone.has(p)));
    setViewerPhotos((prev) => {
      const kept = prev.filter((p) => !gone.has(p.path));
      return kept;
    });
    setViewerIndex((i) => {
      if (i === null) return null;
      const kept = viewerPhotos.filter((p) => !gone.has(p.path));
      if (kept.length === 0) return null;
      return Math.min(i, kept.length - 1);
    });
    setConfirmDelete(null);
    setSelecting(false);
    setStatus(
      failed.length === 0
        ? "Deleted " + gone.size + (gone.size === 1 ? " photo." : " photos.")
        : "Deleted " + gone.size + ", " + failed.length + " failed.",
    );
  };

  const sharePhotos = (paths: string[]): void => {
    let ok = 0;
    for (const p of paths) {
      try {
        const { code } = runCli(
          "sevyn files clipboard set copy " +
            quoteArg(dirOf(p)) +
            " " +
            quoteArg(baseOf(p)) +
            " file",
        );
        if (code === 0) ok++;
      } catch {
        // One failure does not stop the rest.
      }
    }
    setStatus(
      ok === 0
        ? "Could not copy to the clipboard."
        : ok === 1
          ? "Copied to the clipboard — paste in Files."
          : "Staged " + ok + " photos in the file clipboard.",
    );
  };

  const addSelectedToAlbum = (id: string): void => {
    const next: LibraryState = {
      ...lib,
      albums: lib.albums.map((a) =>
        a.id === id
          ? {
              ...a,
              photos: a.photos.concat(selected.filter((p) => a.photos.indexOf(p) < 0)),
            }
          : a,
      ),
    };
    if (saveLib(next)) {
      setStatus("Added " + selected.length + " to the album.");
    }
    setShowAddToAlbum(false);
  };

  const createAlbumWith = (name: string, paths: string[]): void => {
    const trimmed = name.trim();
    if (trimmed === "") return;
    const album: Album = {
      ...createAlbum(trimmed, "album-" + Date.now(), new Date().toISOString()),
      photos: paths.slice(),
    };
    const next: LibraryState = { ...lib, albums: lib.albums.concat([album]) };
    if (saveLib(next)) {
      setStatus('Created album "' + trimmed + '".');
    }
    setNewAlbumName("");
    setShowNewAlbum(false);
    setShowAddToAlbum(false);
  };

  const pressPhoto = (photo: PhotoFile, list: PhotoFile[]): void => {
    if (selecting) {
      setSelected((prev) =>
        prev.indexOf(photo.path) >= 0
          ? prev.filter((p) => p !== photo.path)
          : prev.concat([photo.path]),
      );
      return;
    }
    const idx = list.findIndex((p) => p.path === photo.path);
    if (idx >= 0) openViewer(list, idx, false);
  };

  const pressEmptySpace = (): void => {
    if (selected.length === 0) return;
    setSelected([]);
    setStatus("Selection cleared.");
  };

  const exitSelecting = (): void => {
    setSelecting(false);
    setSelected([]);
    setShowAddToAlbum(false);
    setConfirmDelete(null);
  };

  // --- render helpers ---

  const renderTopButton = (
    label: string,
    onPress: () => void,
    color?: string,
    icon?: string,
  ): React.ReactElement => (
    <Pressable
      onPress={onPress}
      style={{
        height: 28,
        paddingLeft: 10,
        paddingRight: 10,
        justifyContent: "center",
        borderRadius: 6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        {icon !== undefined ? (
          <VectorIcon
            name={icon}
            size={15}
            color={color ?? colors.textPrimary}
            style={{ marginRight: 5 }}
          />
        ) : null}
        <Text
          style={{
            ...typeStyle("body"),
            color: color ?? colors.textPrimary,
          }}
        >
          {label}
        </Text>
      </View>
    </Pressable>
  );

  const renderSegment = (label: string, target: ViewName): React.ReactElement => {
    const active = view === target || (target === "albums" && view === "album");
    return (
      <Pressable
        onPress={() => {
          setView(target);
          if (target !== "album") setAlbumId(null);
        }}
        style={{
          height: 24,
          paddingLeft: 10,
          paddingRight: 10,
          justifyContent: "center",
          borderRadius: 5,
          backgroundColor: active ? selectionFill : "#00000000",
        }}
      >
        <Text
          style={{
            ...typeStyle("body"),
            fontWeight: active ? "bold" : "normal",
            color: active ? accentText : colors.textSecondary,
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  };

  const renderTopBar = (): React.ReactElement => (
    <View
      style={{
        height: 32,
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 12,
        paddingRight: 12,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          backgroundColor: colors.sunken,
          borderRadius: 6,
          height: 28,
          padding: 2,
          alignItems: "center",
        }}
      >
        {renderSegment("Library", "library")}
        {renderSegment("Albums", "albums")}
        {renderSegment("Memories", "memories")}
      </View>
      <View style={{ flex: 1 }} />
      {renderTopButton(
        "Search",
        () => {
          setView("search");
          setSearchNote(null);
        },
        undefined,
        "search",
      )}
      {view === "albums"
        ? renderTopButton("New Album", () => setShowNewAlbum(true), undefined, "add")
        : renderTopButton(density === "comfortable" ? "Compact" : "Comfortable", () =>
            setDensity((d) => (d === "comfortable" ? "compact" : "comfortable")),
          )}
      {renderTopButton(selecting ? "Done" : "Select", () => {
        if (selecting) exitSelecting();
        else {
          setSelecting(true);
          setStatus("Select photos.");
        }
      })}
    </View>
  );

  const renderThumb = (
    photo: PhotoFile,
    width: number,
    height: number,
    radius: number,
  ): React.ReactElement => {
    if (isDecodableName(photo.name)) {
      return (
        <Image
          source={photo.path}
          resizeMode="cover"
          style={{ width, height, borderRadius: radius }}
        />
      );
    }
    // No decoder for this format yet (GIF still lacks one) —
    // an honest type tile, never a fake thumbnail.
    return (
      <View
        style={{
          width,
          height,
          borderRadius: radius,
          backgroundColor: "#f59e0b",
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ fontSize: 20, fontWeight: "bold", color: "#ffffff" }}>
          {extensionOf(photo.name).toUpperCase()}
        </Text>
      </View>
    );
  };

  const renderPhotoCell = (
    photo: PhotoFile,
    slot: number,
    cols: number,
    geom: GridGeometry,
    list: PhotoFile[],
  ): React.ReactElement => {
    const rect = gridCellRect(slot, cols, geom);
    const isSelected = selected.indexOf(photo.path) >= 0;
    return (
      <Pressable
        key={photo.path}
        onPress={() => pressPhoto(photo, list)}
        style={{
          position: "absolute",
          left: rect.x - geom.padX,
          top: rect.y - geom.padY,
          width: geom.cellWidth,
          height: geom.cellHeight,
          borderRadius: 8,
          backgroundColor: isSelected ? selectionFill : "#00000000",
          alignItems: "center",
          paddingTop: 4,
        }}
      >
        {renderThumb(photo, geom.cellWidth - 8, geom.thumbHeight, 6)}
        <Text
          style={{
            ...typeStyle("caption"),
            color: colors.textSecondary,
            textAlign: "center",
            marginTop: 4,
          }}
          numberOfLines={1}
        >
          {photo.name}
        </Text>
        {selecting ? (
          <View
            style={{
              position: "absolute",
              left: 6,
              top: 6,
              width: 20,
              height: 20,
              borderRadius: 10,
              backgroundColor: isSelected ? accentFill : colors.surface,
              borderWidth: 1,
              borderColor: isSelected ? accentFill : colors.border,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            {isSelected ? (
<VectorIcon name="checkmark" size={12} color="#ffffff" />
            ) : null}
          </View>
        ) : null}
      </Pressable>
    );
  };

  // A chronological grid: date headers (title3 bold) over the
  // Files grid cells. The headers scroll with the content — the
  // renderer exposes no scroll offset, so sticky headers need
  // renderer support (follow-up, see the file header).
  const renderPhotoGrid = (list: PhotoFile[]): React.ReactElement => {
    const listGroups = groupPhotosByDay(list);
    return (
      <View>
        {listGroups.map((group) => (
          <View key={group.key}>
            <View style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 16 }}>
              <Text
                style={{
                  ...typeStyle("title3"),
                  fontWeight: "bold",
                  color: colors.textPrimary,
                }}
              >
                {group.label}
              </Text>
              <Text style={{ ...typeStyle("caption"), color: colors.textSecondary }}>
                {group.sublabel}
              </Text>
            </View>
            <View
              style={{
                height: gridWrapperHeight(gridRows(group.photos.length, columns), g),
              }}
            >
              {group.photos.map((p, j) => renderPhotoCell(p, j, columns, g, list))}
            </View>
          </View>
        ))}
      </View>
    );
  };

  const renderEmptyState = (
    title: string,
    body: string,
    actionLabel?: string,
    onAction?: () => void,
  ): React.ReactElement => (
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
          backgroundColor: Sevyn.appColor,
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
          {Sevyn.appGlyph}
        </Text>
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
        {title}
      </Text>
      <Text
        style={{
          ...typeStyle("body"),
          color: colors.textSecondary,
          textAlign: "center",
          marginTop: 8,
        }}
      >
        {body}
      </Text>
      {actionLabel && onAction ? (
        <Pressable
          onPress={onAction}
          style={{
            marginTop: 16,
            height: 36,
            paddingLeft: 16,
            paddingRight: 16,
            borderRadius: 6,
            backgroundColor: accentFill,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text
            style={{
              ...typeStyle("body"),
              fontWeight: "bold",
              color: resolveAccent(accent, mode).onFill,
            }}
          >
            {actionLabel}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );

  const renderLibrary = (): React.ReactElement => {
    if (photos.length === 0) {
      return renderEmptyState(
        "No photos yet",
        "Photos saved on this device or imported from Files will appear here.",
        "Import from Files…",
        () => {
          Sevyn.launchApp("files");
        },
      );
    }
    return (
      <ScrollView style={{ flex: 1 }} onPress={pressEmptySpace}>
        {renderPhotoGrid(photos)}
      </ScrollView>
    );
  };

  const renderMiniCell = (photo: PhotoFile | null, key: string): React.ReactElement => (
    <View
      key={key}
      style={{
        width: 60,
        height: 46,
        margin: 2,
        borderRadius: 4,
        backgroundColor: colors.sunken,
        overflow: "hidden",
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      {photo ? renderThumb(photo, 60, 46, 4) : null}
    </View>
  );

  const renderSmartCard = (album: SmartAlbum): React.ReactElement => {
    const preview: (PhotoFile | null)[] = album.photos.slice(0, 4);
    while (preview.length < 4) preview.push(null);
    return (
      <Pressable
        key={album.id}
        onPress={() => {
          setAlbumId("smart:" + album.id);
          setView("album");
        }}
        style={{
          width: 140,
          height: 160,
          marginRight: 12,
          borderRadius: 10,
          backgroundColor: colors.surface,
          borderWidth: 1,
          borderColor: colors.border,
          paddingTop: 8,
        }}
      >
        <View
          style={{
            width: 128,
            marginLeft: 6,
            flexDirection: "row",
            flexWrap: "wrap",
          }}
        >
          {preview.map((p, i) => renderMiniCell(p, album.id + "-" + i))}
        </View>
        <Text
          style={{
            ...typeStyle("headline"),
            color: colors.textPrimary,
            marginTop: 8,
            marginLeft: 12,
          }}
        >
          {album.name}
        </Text>
        <Text
          style={{
            ...typeStyle("subhead"),
            color: colors.textSecondary,
            marginLeft: 12,
          }}
        >
          {album.photos.length + (album.photos.length === 1 ? " photo" : " photos")}
        </Text>
      </Pressable>
    );
  };

  const renderUserAlbumCard = (album: Album): React.ReactElement => {
    const cover = albumCover(album);
    const coverPhoto = cover ? (byPath.get(cover) ?? null) : null;
    return (
      <Pressable
        key={album.id}
        onPress={() => {
          setAlbumId(album.id);
          setView("album");
        }}
        style={{
          width: 200,
          height: 180,
          marginRight: 12,
          marginBottom: 12,
          borderRadius: 10,
          backgroundColor: colors.surface,
          borderWidth: 1,
          borderColor: colors.border,
        }}
      >
        {coverPhoto ? (
          renderThumb(coverPhoto, 200, 132, 10)
        ) : (
          <View
            style={{
              width: 200,
              height: 132,
              borderRadius: 10,
              backgroundColor: colors.sunken,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text
              style={{
                fontSize: 28,
                fontWeight: "bold",
                color: colors.textMuted,
              }}
            >
              {album.name.slice(0, 1).toUpperCase()}
            </Text>
          </View>
        )}
        <Text
          style={{
            ...typeStyle("headline"),
            color: colors.textPrimary,
            marginTop: 8,
            marginLeft: 12,
          }}
          numberOfLines={1}
        >
          {album.name}
        </Text>
        <Text
          style={{
            ...typeStyle("subhead"),
            color: colors.textSecondary,
            marginLeft: 12,
          }}
        >
          {album.photos.length + (album.photos.length === 1 ? " photo" : " photos")}
        </Text>
      </Pressable>
    );
  };

  const renderAlbums = (): React.ReactElement => (
    <ScrollView style={{ flex: 1 }}>
      {showNewAlbum ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: 16,
            paddingRight: 16,
            paddingTop: 16,
          }}
        >
          <TextInput
            value={newAlbumName}
            onChangeText={setNewAlbumName}
            placeholder="Album name"
            style={{
              flex: 1,
              height: 36,
              backgroundColor: colors.sunken,
              borderRadius: 6,
              paddingLeft: 12,
              paddingRight: 12,
              color: colors.textPrimary,
            }}
          />
          <Pressable
            onPress={() => createAlbumWith(newAlbumName, [])}
            style={{
              marginLeft: 8,
              height: 36,
              paddingLeft: 16,
              paddingRight: 16,
              borderRadius: 6,
              backgroundColor: accentFill,
              justifyContent: "center",
            }}
          >
            <Text
              style={{
                ...typeStyle("body"),
                fontWeight: "bold",
                color: resolveAccent(accent, mode).onFill,
              }}
            >
              Create
            </Text>
          </Pressable>
          <Pressable
            onPress={() => {
              setShowNewAlbum(false);
              setNewAlbumName("");
            }}
            style={{ marginLeft: 8, height: 36, justifyContent: "center" }}
          >
            <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
              Cancel
            </Text>
          </Pressable>
        </View>
      ) : null}
      <Text
        style={{
          ...typeStyle("title2"),
          fontWeight: "bold",
          color: colors.textPrimary,
          paddingLeft: 16,
          paddingTop: 16,
        }}
      >
        Smart Albums
      </Text>
      <ScrollView style={{ flexDirection: "row", marginTop: 12, paddingLeft: 16 }}>
        {smart.map((a) => renderSmartCard(a))}
      </ScrollView>
      <Text
        style={{
          ...typeStyle("title2"),
          fontWeight: "bold",
          color: colors.textPrimary,
          paddingLeft: 16,
          paddingTop: 24,
        }}
      >
        Your Albums
      </Text>
      {lib.albums.length === 0 ? (
        <Text
          style={{
            ...typeStyle("body"),
            color: colors.textSecondary,
            paddingLeft: 16,
            paddingTop: 8,
          }}
        >
          No albums yet — tap + New Album to make one.
        </Text>
      ) : (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            paddingLeft: 16,
            paddingTop: 12,
          }}
        >
          {lib.albums.map((a) => renderUserAlbumCard(a))}
        </View>
      )}
    </ScrollView>
  );

  const renderAlbumDetail = (): React.ReactElement => {
    if (currentAlbum === null) {
      return renderEmptyState(
        "Album not found",
        "This album is no longer on this device.",
        "Back to Albums",
        () => setView("albums"),
      );
    }
    const name = currentAlbum.album.name;
    const list = currentAlbumPhotos;
    return (
      <View style={{ flex: 1 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: 16,
            paddingRight: 16,
            paddingTop: 12,
            paddingBottom: 4,
          }}
        >
          <Pressable
            onPress={() => {
              setView("albums");
              setAlbumId(null);
              setRenaming(false);
              setConfirmAlbumDelete(false);
            }}
            style={{ height: 28, justifyContent: "center" }}
          >
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <VectorIcon name="chevron-back" size={15} color={accentText} style={{ marginRight: 2 }} />
              <Text style={{ ...typeStyle("body"), color: accentText }}>Albums</Text>
            </View>
          </Pressable>
          <View style={{ flex: 1 }} />
          {currentAlbum.kind === "user" && !renaming
            ? renderTopButton("Rename", () => {
                setRenameName(name);
                setRenaming(true);
              })
            : null}
          {currentAlbum.kind === "user" && !renaming
            ? renderTopButton("Delete", () => setConfirmAlbumDelete(true), dangerText)
            : null}
        </View>
        {renaming ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              paddingLeft: 16,
              paddingRight: 16,
              paddingBottom: 8,
            }}
          >
            <TextInput
              value={renameName}
              onChangeText={setRenameName}
              placeholder="Album name"
              style={{
                flex: 1,
                height: 36,
                backgroundColor: colors.sunken,
                borderRadius: 6,
                paddingLeft: 12,
                paddingRight: 12,
                color: colors.textPrimary,
              }}
            />
            <Pressable
              onPress={() => {
                const trimmed = renameName.trim();
                if (trimmed === "") return;
                const next: LibraryState = {
                  ...lib,
                  albums: lib.albums.map((a) =>
                    a.id === albumId ? { ...a, name: trimmed } : a,
                  ),
                };
                if (saveLib(next)) setStatus("Renamed album.");
                setRenaming(false);
              }}
              style={{
                marginLeft: 8,
                height: 36,
                paddingLeft: 16,
                paddingRight: 16,
                borderRadius: 6,
                backgroundColor: accentFill,
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  fontWeight: "bold",
                  color: resolveAccent(accent, mode).onFill,
                }}
              >
                Save
              </Text>
            </Pressable>
            <Pressable
              onPress={() => setRenaming(false)}
              style={{ marginLeft: 8, height: 36, justifyContent: "center" }}
            >
              <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
                Cancel
              </Text>
            </Pressable>
          </View>
        ) : (
          <Text
            style={{
              ...typeStyle("title2"),
              fontWeight: "bold",
              color: colors.textPrimary,
              paddingLeft: 16,
            }}
          >
            {name}
          </Text>
        )}
        {confirmAlbumDelete ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              paddingLeft: 16,
              paddingRight: 16,
              paddingTop: 8,
            }}
          >
            <Text
              style={{
                ...typeStyle("body"),
                color: colors.textPrimary,
                flex: 1,
              }}
            >
              Delete this album? The photos stay in your library.
            </Text>
            <Pressable
              onPress={() => {
                const next: LibraryState = {
                  ...lib,
                  albums: lib.albums.filter((a) => a.id !== albumId),
                };
                if (saveLib(next)) setStatus("Deleted album.");
                setConfirmAlbumDelete(false);
                setView("albums");
                setAlbumId(null);
              }}
              style={{ height: 28, justifyContent: "center", paddingLeft: 8 }}
            >
              <Text style={{ ...typeStyle("body"), color: dangerText }}>Delete</Text>
            </Pressable>
            <Pressable
              onPress={() => setConfirmAlbumDelete(false)}
              style={{ height: 28, justifyContent: "center", paddingLeft: 12 }}
            >
              <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
                Cancel
              </Text>
            </Pressable>
          </View>
        ) : null}
        {list.length === 0 ? (
          renderEmptyState(
            "This album is empty",
            "Drag photos here or add them from your library.",
            "Add from Library",
            () => {
              setView("library");
              setSelecting(true);
              setStatus("Select photos, then Add to Album.");
            },
          )
        ) : (
          <ScrollView style={{ flex: 1 }} onPress={pressEmptySpace}>
            {renderPhotoGrid(list)}
          </ScrollView>
        )}
      </View>
    );
  };

  const renderMemoryCard = (m: Memory): React.ReactElement => {
    const cover = m.cover ? (byPath.get(m.cover) ?? null) : null;
    const width = surfaceSize.width - 32;
    return (
      <Pressable
        key={m.id}
        onPress={() => openViewer(m.photos, 0, true)}
        style={{
          marginLeft: 16,
          marginRight: 16,
          marginTop: 16,
          height: 240,
          borderRadius: 12,
          backgroundColor: "#000000",
        }}
      >
        {cover ? (
          renderThumb(cover, width, 240, 12)
        ) : (
          <View style={{ width, height: 240, backgroundColor: colors.sunken }} />
        )}
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            height: 110,
            backgroundColor: "#00000099",
          }}
        />
        <View style={{ position: "absolute", left: 16, bottom: 16, right: 16 }}>
          <Text
            style={{
              ...typeStyle("largeTitle"),
              fontWeight: "bold",
              color: "#ffffff",
            }}
          >
            {m.title}
          </Text>
          <Text
            style={{
              ...typeStyle("headline"),
              color: "#ffffffcc",
              marginTop: 4,
            }}
          >
            {m.subtitle}
          </Text>
        </View>
      </Pressable>
    );
  };

  const renderMemories = (): React.ReactElement => {
    if (memories.length === 0) {
      return renderEmptyState(
        "No memories yet",
        "Memories appear once dated photos are on this device.",
      );
    }
    return (
      <ScrollView style={{ flex: 1 }}>
        {memories.map((m) => renderMemoryCard(m))}
        <View style={{ height: 16 }} />
      </ScrollView>
    );
  };

  const renderSearch = (): React.ReactElement => {
    const cellW = searchCellWidth(surfaceSize.width);
    const thumbH = Math.round(cellW * 0.75);
    const searchGeom: GridGeometry = {
      cellWidth: cellW,
      cellHeight: thumbH + 20,
      pitch: 12,
      thumbHeight: thumbH,
      padX: 16,
      padY: 8,
    };
    const months = (() => {
      const seen = new Map<string, string>();
      for (const p of photos) {
        const d = parsePhotoDate(p.name);
        if (!d) continue;
        const key = d.year + "-" + String(d.month).padStart(2, "0");
        if (!seen.has(key)) {
          seen.set(
            key,
            [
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
            ][d.month - 1] +
              " " +
              d.year,
          );
        }
      }
      return [...seen.entries()]
        .sort((a, b) => (a[0] < b[0] ? 1 : -1))
        .map(([key, label]) => ({ key, label }));
    })();
    const pill = (
      label: string,
      active: boolean,
      onPress: () => void,
    ): React.ReactElement => (
      <Pressable
        key={label}
        onPress={onPress}
        style={{
          height: 28,
          borderRadius: 14,
          borderWidth: 1,
          borderColor: active ? accentFill : colors.border,
          backgroundColor: active ? selectionFill : colors.surface,
          paddingLeft: 12,
          paddingRight: 12,
          justifyContent: "center",
          marginRight: 8,
          marginBottom: 8,
        }}
      >
        <Text
          style={{
            ...typeStyle("body"),
            color: active ? accentText : colors.textPrimary,
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
    return (
      <ScrollView style={{ flex: 1 }}>
        <View style={{ padding: 16 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              height: 36,
              backgroundColor: colors.sunken,
              borderRadius: 8,
              paddingLeft: 12,
              paddingRight: 12,
            }}
          >
            <VectorIcon name="search" size={16} color={colors.textSecondary} style={{ marginRight: 8 }} />
            <TextInput
              value={query}
              onChangeText={(v: string) => setQuery(v)}
              placeholder="Search photos"
              style={{ flex: 1, height: 36, color: colors.textPrimary }}
            />
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 12 }}>
            {pill("People", false, () => {
              setSearchNote(
                "Photos doesn't tag people yet — search matches file names, dates, and media types.",
              );
            })}
            {pill("Places", false, () => {
              setSearchNote(
                "Photos doesn't tag places yet — search matches file names, dates, and media types.",
              );
            })}
            {pill("Dates", datesOpen, () => {
              setDatesOpen(!datesOpen);
              setMediaOpen(false);
              setSearchNote(null);
            })}
            {pill("Media Types", mediaOpen, () => {
              setMediaOpen(!mediaOpen);
              setDatesOpen(false);
              setSearchNote(null);
            })}
          </View>
          {searchNote ? (
            <Text
              style={{
                ...typeStyle("caption"),
                color: colors.textSecondary,
                marginTop: 4,
              }}
            >
              {searchNote}
            </Text>
          ) : null}
          {datesOpen ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 4 }}>
              {months.map((m) =>
                pill(
                  m.label,
                  searchFilter !== null &&
                    searchFilter.kind === "month" &&
                    searchFilter.key === m.key,
                  () => {
                    setSearchFilter(
                      searchFilter !== null &&
                        searchFilter.kind === "month" &&
                        searchFilter.key === m.key
                        ? null
                        : { kind: "month", key: m.key, label: m.label },
                    );
                  },
                ),
              )}
              {months.length === 0 ? (
                <Text
                  style={{
                    ...typeStyle("caption"),
                    color: colors.textSecondary,
                  }}
                >
                  No dated photos yet.
                </Text>
              ) : null}
            </View>
          ) : null}
          {mediaOpen ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 4 }}>
              {pill(
                "Photos",
                searchFilter !== null &&
                  searchFilter.kind === "media" &&
                  searchFilter.media === "photos",
                () =>
                  setSearchFilter(
                    searchFilter !== null &&
                      searchFilter.kind === "media" &&
                      searchFilter.media === "photos"
                      ? null
                      : { kind: "media", media: "photos", label: "Photos" },
                  ),
              )}
              {pill(
                "Videos",
                searchFilter !== null &&
                  searchFilter.kind === "media" &&
                  searchFilter.media === "videos",
                () =>
                  setSearchFilter(
                    searchFilter !== null &&
                      searchFilter.kind === "media" &&
                      searchFilter.media === "videos"
                      ? null
                      : { kind: "media", media: "videos", label: "Videos" },
                  ),
              )}
              {pill(
                "Screenshots",
                searchFilter !== null &&
                  searchFilter.kind === "media" &&
                  searchFilter.media === "screenshots",
                () =>
                  setSearchFilter(
                    searchFilter !== null &&
                      searchFilter.kind === "media" &&
                      searchFilter.media === "screenshots"
                      ? null
                      : {
                          kind: "media",
                          media: "screenshots",
                          label: "Screenshots",
                        },
                  ),
              )}
            </View>
          ) : null}
          <Text
            style={{
              ...typeStyle("caption"),
              color: colors.textSecondary,
              marginTop: 12,
            }}
          >
            {searchResults.length + (searchResults.length === 1 ? " result" : " results")}
          </Text>
        </View>
        {searchResults.length === 0 ? (
          renderEmptyState(
            "No matching photos",
            "Try searching for a date, location, or file type.",
          )
        ) : (
          <View
            style={{
              height: gridWrapperHeight(
                gridRows(searchResults.length, SEARCH_COLUMNS),
                searchGeom,
              ),
            }}
          >
            {searchResults.map((p, j) =>
              renderPhotoCell(p, j, SEARCH_COLUMNS, searchGeom, searchResults),
            )}
          </View>
        )}
      </ScrollView>
    );
  };

  const renderStatusBar = (): React.ReactElement => (
    <View
      style={{
        height: 28,
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 16,
        paddingRight: 16,
        borderTopWidth: 1,
        borderTopColor: colors.border,
        backgroundColor: colors.surface,
      }}
    >
      <Text
        style={{ ...typeStyle("caption"), color: colors.textSecondary }}
        numberOfLines={1}
      >
        {status !== ""
          ? status
          : photos.length + (photos.length === 1 ? " photo" : " photos")}
      </Text>
      <View style={{ flex: 1 }} />
      {selecting ? (
        <Text style={{ ...typeStyle("caption"), color: colors.textSecondary }}>
          {selected.length + " selected"}
        </Text>
      ) : null}
    </View>
  );

  const renderActionBar = (): React.ReactElement => {
    const bar = (children: React.ReactNode): React.ReactElement => (
      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 44,
          alignItems: "center",
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            backgroundColor: colors.elevated,
            borderRadius: 12,
            borderWidth: 1,
            borderColor: colors.border,
            paddingLeft: 8,
            paddingRight: 8,
            paddingTop: 4,
            paddingBottom: 4,
          }}
        >
          {children}
        </View>
      </View>
    );
    const action = (
      label: string,
      onPress: () => void,
      color?: string,
    ): React.ReactElement => (
      <Pressable
        onPress={onPress}
        style={{
          height: 36,
          paddingLeft: 12,
          paddingRight: 12,
          justifyContent: "center",
        }}
      >
        <Text style={{ ...typeStyle("body"), color: color ?? colors.textPrimary }}>
          {label}
        </Text>
      </Pressable>
    );
    if (confirmDelete === "selection") {
      return bar(
        <React.Fragment>
          <Text
            style={{
              ...typeStyle("body"),
              color: colors.textPrimary,
              paddingLeft: 8,
              paddingRight: 8,
            }}
          >
            {"Delete " + selected.length + "?"}
          </Text>
          {action("Delete", () => deletePhotos(selected), dangerText)}
          {action("Cancel", () => setConfirmDelete(null))}
        </React.Fragment>,
      );
    }
    return (
      <React.Fragment>
        {showAddToAlbum ? (
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 100,
              alignItems: "center",
            }}
          >
            <View
              style={{
                width: 280,
                backgroundColor: colors.elevated,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: colors.border,
                padding: 12,
              }}
            >
              <Text
                style={{
                  ...typeStyle("headline"),
                  color: colors.textPrimary,
                  marginBottom: 8,
                }}
              >
                Add to album
              </Text>
              {lib.albums.map((a) => (
                <Pressable
                  key={a.id}
                  onPress={() => addSelectedToAlbum(a.id)}
                  style={{ height: 32, justifyContent: "center" }}
                >
                  <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                    {a.name + " (" + a.photos.length + ")"}
                  </Text>
                </Pressable>
              ))}
              {showNewAlbum ? (
                <View style={{ flexDirection: "row", marginTop: 8 }}>
                  <TextInput
                    value={newAlbumName}
                    onChangeText={setNewAlbumName}
                    placeholder="New album name"
                    style={{
                      flex: 1,
                      height: 36,
                      backgroundColor: colors.sunken,
                      borderRadius: 6,
                      paddingLeft: 12,
                      paddingRight: 12,
                      color: colors.textPrimary,
                    }}
                  />
                  <Pressable
                    onPress={() => createAlbumWith(newAlbumName, selected)}
                    style={{
                      marginLeft: 8,
                      height: 36,
                      paddingLeft: 12,
                      paddingRight: 12,
                      borderRadius: 6,
                      backgroundColor: accentFill,
                      justifyContent: "center",
                    }}
                  >
                    <Text
                      style={{
                        ...typeStyle("body"),
                        fontWeight: "bold",
                        color: resolveAccent(accent, mode).onFill,
                      }}
                    >
                      Create
                    </Text>
                  </Pressable>
                </View>
              ) : (
                <Pressable
                  onPress={() => setShowNewAlbum(true)}
                  style={{ height: 32, justifyContent: "center" }}
                >
                  <Text style={{ ...typeStyle("body"), color: accentText }}>
                    + New album…
                  </Text>
                </Pressable>
              )}
            </View>
          </View>
        ) : null}
        {bar(
          <React.Fragment>
            {action("Add to Album", () => {
              setShowAddToAlbum(!showAddToAlbum);
              setConfirmDelete(null);
            })}
            {action("Share", () => sharePhotos(selected))}
            {action("Delete", () => setConfirmDelete("selection"), dangerText)}
          </React.Fragment>,
        )}
      </React.Fragment>
    );
  };

  // --- viewer ---

  const renderViewer = (): React.ReactElement | null => {
    if (viewerIndex === null) return null;
    const photo = viewerPhotos[viewerIndex];
    if (!photo) return null;
    const fav = lib.favourites.indexOf(photo.path) >= 0;
    const decodable = isDecodableName(photo.name);
    const isVideo = isVideoName(photo.name);
    const date = parsePhotoDate(photo.name);
    return (
      <Pressable onPress={pokeChrome} style={{ flex: 1, backgroundColor: "#000000" }}>
        {decodable ? (
          <Image
            source={photo.path}
            resizeMode="cover"
            style={{
              width: surfaceSize.width,
              height: surfaceSize.height,
            }}
          />
        ) : (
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
                width: 96,
                height: 96,
                borderRadius: 12,
                backgroundColor: "#f59e0b",
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text style={{ fontSize: 28, fontWeight: "bold", color: "#ffffff" }}>
                {extensionOf(photo.name).toUpperCase()}
              </Text>
            </View>
            <Text
              style={{
                ...typeStyle("title2"),
                fontWeight: "bold",
                color: "#ffffff",
                textAlign: "center",
                marginTop: 16,
              }}
            >
              {photo.name}
            </Text>
            <Text
              style={{
                ...typeStyle("body"),
                color: "#ffffffcc",
                textAlign: "center",
                marginTop: 8,
              }}
            >
              {isVideo
                ? "Videos play in the Video app."
                : "This format has no decoder yet (GIF) — it opens in the Browser for now."}
            </Text>
            <Pressable
              onPress={() => {
                // M5: video files hand off to the native Video
                // player; the Browser keeps the formats Photos
                // cannot decode (GIF).
                const app = isVideo ? "video" : "browser";
                if (!Sevyn.launchApp(app, photo.path)) {
                  setViewerNote(
                    isVideo ? "Could not open Video." : "Could not open the Browser.",
                  );
                }
              }}
              style={{
                marginTop: 16,
                height: 36,
                paddingLeft: 16,
                paddingRight: 16,
                borderRadius: 6,
                backgroundColor: accentFill,
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  fontWeight: "bold",
                  color: resolveAccent(accent, mode).onFill,
                }}
              >
                {isVideo ? "Open in Video" : "Open in Browser"}
              </Text>
            </Pressable>
          </View>
        )}
        {!chromeHidden ? (
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: 0,
              height: 52,
              flexDirection: "row",
              alignItems: "center",
              paddingLeft: 16,
              paddingRight: 16,
              backgroundColor: "#00000066",
            }}
          >
            <Pressable
              onPress={closeViewer}
              style={{ height: 36, justifyContent: "center" }}
            >
              <View style={{ flexDirection: "row", alignItems: "center" }}>
                <VectorIcon name="chevron-back" size={15} color="#ffffff" style={{ marginRight: 2 }} />
                <Text
                  style={{
                    ...typeStyle("body"),
                    fontWeight: "bold",
                    color: "#ffffff",
                  }}
                >
                  Library
                </Text>
              </View>
            </Pressable>
            <Text
              style={{
                ...typeStyle("title3"),
                color: "#ffffff",
                flex: 1,
                textAlign: "center",
              }}
              numberOfLines={1}
            >
              {photo.name}
            </Text>
            <Pressable
              onPress={() => {
                setMetaOpen(!metaOpen);
                pokeChrome();
              }}
              style={{ height: 36, justifyContent: "center" }}
            >
              <Text style={{ ...typeStyle("body"), color: "#ffffff" }}>Info</Text>
            </Pressable>
          </View>
        ) : null}
        {!chromeHidden && viewerPhotos.length > 1 ? (
          <React.Fragment>
            <Pressable
              onPress={() => stepViewer(-1)}
              style={{
                position: "absolute",
                left: 16,
                top: surfaceSize.height / 2 - 20,
                width: 40,
                height: 40,
                borderRadius: 20,
                backgroundColor: "#00000080",
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <VectorIcon name="chevron-back" size={24} color="#ffffff" />
            </Pressable>
            <Pressable
              onPress={() => stepViewer(1)}
              style={{
                position: "absolute",
                right: metaOpen ? 296 : 16,
                top: surfaceSize.height / 2 - 20,
                width: 40,
                height: 40,
                borderRadius: 20,
                backgroundColor: "#00000080",
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <VectorIcon name="chevron-forward" size={24} color="#ffffff" />
            </Pressable>
          </React.Fragment>
        ) : null}
        {!chromeHidden && confirmDelete !== "viewer" && viewerNote === null ? (
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 24,
              alignItems: "center",
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                backgroundColor: colors.elevated,
                borderRadius: 18,
                borderWidth: 1,
                borderColor: colors.border,
                paddingLeft: 8,
                paddingRight: 8,
                paddingTop: 4,
                paddingBottom: 4,
              }}
            >
              {slideshow ? (
                <React.Fragment>
                  <Pressable
                    onPress={() => {
                      setSlideshow(false);
                      pokeChrome();
                    }}
                    style={{
                      height: 36,
                      paddingLeft: 12,
                      paddingRight: 12,
                      justifyContent: "center",
                    }}
                  >
                    <Text style={{ ...typeStyle("body"), color: "#ffffff" }}>Pause</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => stepViewer(1)}
                    style={{
                      height: 36,
                      paddingLeft: 12,
                      paddingRight: 12,
                      justifyContent: "center",
                    }}
                  >
                    <Text style={{ ...typeStyle("body"), color: "#ffffff" }}>Skip</Text>
                  </Pressable>
                  <Pressable
                    onPress={closeViewer}
                    style={{
                      height: 36,
                      paddingLeft: 12,
                      paddingRight: 12,
                      justifyContent: "center",
                    }}
                  >
                    <Text style={{ ...typeStyle("body"), color: "#ffffff" }}>Exit</Text>
                  </Pressable>
                </React.Fragment>
              ) : (
                <React.Fragment>
                  <Pressable
                    onPress={() => {
                      toggleFavouritePath(photo.path);
                      pokeChrome();
                    }}
                    style={{
                      height: 36,
                      paddingLeft: 12,
                      paddingRight: 12,
                      justifyContent: "center",
                    }}
                  >
                    <VectorIcon
                      name={fav ? "heart" : "heart-outline"}
                      size={20}
                      color={fav ? tokens.color.danger.dark : "#ffffff"}
                    />
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      setViewerNote("Photo editing isn't available yet.");
                      pokeChrome();
                    }}
                    style={{
                      height: 36,
                      paddingLeft: 12,
                      paddingRight: 12,
                      justifyContent: "center",
                    }}
                  >
                    <Text style={{ ...typeStyle("body"), color: "#ffffff" }}>Edit</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      sharePhotos([photo.path]);
                      setViewerNote("Copied to the clipboard — paste in Files.");
                      pokeChrome();
                    }}
                    style={{
                      height: 36,
                      paddingLeft: 12,
                      paddingRight: 12,
                      justifyContent: "center",
                    }}
                  >
                    <Text style={{ ...typeStyle("body"), color: "#ffffff" }}>Share</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      setConfirmDelete("viewer");
                      pokeChrome();
                    }}
                    style={{
                      height: 36,
                      paddingLeft: 12,
                      paddingRight: 12,
                      justifyContent: "center",
                    }}
                  >
                    <Text style={{ ...typeStyle("body"), color: dangerText }}>
                      Delete
                    </Text>
                  </Pressable>
                </React.Fragment>
              )}
            </View>
          </View>
        ) : null}
        {!chromeHidden && confirmDelete === "viewer" ? (
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 96,
              alignItems: "center",
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                backgroundColor: colors.elevated,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: colors.border,
                paddingLeft: 12,
                paddingRight: 8,
                paddingTop: 8,
                paddingBottom: 8,
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  color: colors.textPrimary,
                  paddingRight: 8,
                }}
              >
                Delete this photo?
              </Text>
              <Pressable
                onPress={() => deletePhotos([photo.path])}
                style={{ height: 36, paddingLeft: 8, justifyContent: "center" }}
              >
                <Text style={{ ...typeStyle("body"), color: dangerText }}>Delete</Text>
              </Pressable>
              <Pressable
                onPress={() => setConfirmDelete(null)}
                style={{
                  height: 36,
                  paddingLeft: 12,
                  paddingRight: 8,
                  justifyContent: "center",
                }}
              >
                <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
                  Cancel
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}
        {!chromeHidden && viewerNote !== null ? (
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 96,
              alignItems: "center",
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                backgroundColor: colors.elevated,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: colors.border,
                paddingLeft: 12,
                paddingRight: 8,
                paddingTop: 8,
                paddingBottom: 8,
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  color: colors.textPrimary,
                  paddingRight: 8,
                }}
              >
                {viewerNote}
              </Text>
              <Pressable
                onPress={() => setViewerNote(null)}
                style={{ height: 36, paddingLeft: 8, justifyContent: "center" }}
              >
                <Text style={{ ...typeStyle("body"), color: accentText }}>OK</Text>
              </Pressable>
            </View>
          </View>
        ) : null}
        {metaOpen ? (
          <View
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              right: 0,
              width: 280,
              backgroundColor: colors.surface,
              borderLeftWidth: 1,
              borderLeftColor: colors.border,
              padding: 16,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                marginBottom: 16,
              }}
            >
              <Text
                style={{
                  ...typeStyle("title3"),
                  fontWeight: "bold",
                  color: colors.textPrimary,
                  flex: 1,
                }}
              >
                Details
              </Text>
              <Pressable
                onPress={() => setMetaOpen(false)}
                style={{
                  height: 36,
                  width: 36,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <VectorIcon name="close" size={18} color={colors.textSecondary} />
              </Pressable>
            </View>
            <Text style={{ ...typeStyle("headline"), color: colors.textPrimary }}>
              {photo.name}
            </Text>
            <Text
              style={{
                ...typeStyle("body"),
                color: colors.textSecondary,
                marginTop: 8,
              }}
            >
              {isVideo
                ? "Video · " + extensionOf(photo.name).toUpperCase()
                : "Photo · " + extensionOf(photo.name).toUpperCase()}
            </Text>
            <Text
              style={{
                ...typeStyle("subhead"),
                color: colors.textSecondary,
                marginTop: 8,
              }}
            >
              {date
                ? [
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
                  ][date.month - 1] +
                  " " +
                  date.day +
                  ", " +
                  date.year +
                  " (from file name)"
                : "Unknown date"}
            </Text>
            <Text
              style={{
                ...typeStyle("caption"),
                color: colors.textSecondary,
                marginTop: 8,
              }}
            >
              {photo.path}
            </Text>
            <View
              style={{ flexDirection: "row", alignItems: "center", marginTop: 16 }}
            >
              <VectorIcon
                name={fav ? "heart" : "heart-outline"}
                size={15}
                color={fav ? tokens.color.danger.dark : colors.textSecondary}
                style={{ marginRight: 6 }}
              />
              <Text style={{ ...typeStyle("body"), color: colors.textSecondary }}>
                {fav ? "Favourite" : "Not a favourite"}
              </Text>
            </View>
            <Text
              style={{
                ...typeStyle("caption"),
                color: colors.textSecondary,
                marginTop: 16,
              }}
            >
              Dimensions and file size need a file-stats verb — not in the CLI yet.
            </Text>
          </View>
        ) : null}
      </Pressable>
    );
  };

  // --- main render ---

  if (viewerIndex !== null) {
    const v = renderViewer();
    return v ?? <View style={{ flex: 1, backgroundColor: "#000000" }} />;
  }
  return (
    <View style={{ flex: 1, backgroundColor: colors.appBody }}>
      {renderTopBar()}
      {view === "library"
        ? renderLibrary()
        : view === "albums"
          ? renderAlbums()
          : view === "album"
            ? renderAlbumDetail()
            : view === "memories"
              ? renderMemories()
              : renderSearch()}
      {renderStatusBar()}
      {selecting && selected.length > 0 ? renderActionBar() : null}
    </View>
  );
}
