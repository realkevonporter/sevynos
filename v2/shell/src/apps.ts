// SevynOS v2 M3 — the shell app registry.
//
// The dock renders from appd (Sevyn.listApps(), via the renderer's
// app store): the installed stock apps, each a .sevyn bundle in
// pristine. These 16 (preinstalled set, Kevon 2026-12-29: Tokrah, Terminal, Browser, Files, Music, Photos, Video, Camera, Messages, Calls, Notes, Calendar, Calculator, Store, Settings, Mini Player) are the FALLBACK when appd's list is empty
// (appd down at first mount) — they match the pristine manifests, so
// the dock looks identical either way. (Installer is not preinstalled — install-mode only. The P6 mini player IS preinstalled (Kevon 2026-12-29) but Shell filters it out of the dock — see MINI_PLAYER_APP_ID below.) Real app icons are staged
// (P2 facelift foundation): each dock id below has a direction-C
// PNG in v2/shell/icons/ (see icons.ts APP_ICON_IDS), rendered over
// the tile by the Dock. The tile colour + glyph survive as the
// fallback for a missing file (a missing file draws nothing, so
// the monogram shows) — third-party apps keep working with no icon.

// The mini-player window's app id (P6). It is a real appd app —
// the registry is the single source of truth, so it lives here —
// but it is NOT a dock app: Shell filters it out of the dock,
// the Launcher, and the desktop icons (see Shell.tsx). The Music
// app launches it from its now-playing bar, and the shell
// publishes its state on the `music.miniplayer` status key.
export const MINI_PLAYER_APP_ID = "music-mini-player";

// The Launcher tile (Kevon, 2027-01-01): a permanent first dock
// tile that opens the all-apps launcher grid. It is NOT an
// installed app — appd never lists it, it cannot be pinned,
// removed, dragged, or launched; Shell intercepts its id and
// opens the grid instead. Every installed app lives in the
// launcher; the dock shows pinned apps (plus running unpinned
// ones) — see dock-pins.ts.
export const LAUNCHER_APP_ID = "launcher";

export const LAUNCHER_APP: ShellApp = {
  id: LAUNCHER_APP_ID,
  name: "Launcher",
  color: "#111827",
  glyph: "▦",
  singleInstance: true,
};

// Default dock pins (Kevon, 2027-01-01): the preinstalled set
// minus Mini Player, in APPS order. Used only until the user
// adds/removes a dock app, which writes the pins file
// (dock-pins.ts); after that the file is the truth, even when
// it is empty.
export const DEFAULT_DOCK_PIN_IDS: string[] = [
  "files",
  "terminal",
  "browser",
  "settings",
  "music",
  "photos",
  "calendar",
  "notes",
  "calculator",
  "camera",
  "video",
  "calls",
  "store",
  "messages",
  "tokrah",
];

export interface ShellApp {
  id: string;
  name: string;
  // Tile background colour.
  color: string;
  // Initial letter drawn on the tile.
  glyph: string;
  // Per-app single-instance flag (default true): a dock click on a
  // running single-instance app focuses it; a running multi-instance
  // app opens a new window instead. Files, Terminal, Notes and
  // Browser are multi-instance (Kevon, 2026-11-10).
  singleInstance: boolean;
  // Installed bundle icons (absolute paths from appd); the dock
  // and launcher prefer these over staged image icons.
  iconLight?: string;
  iconDark?: string;
}

export const APPS: ShellApp[] = [
  { id: "files", name: "Files", color: "#3b82f6", glyph: "F", singleInstance: false },
  {
    id: "terminal",
    name: "Terminal",
    color: "#111827",
    glyph: ">",
    singleInstance: false,
  },
  { id: "browser", name: "Falcon", color: "#0ea5e9", glyph: "F", singleInstance: false },
  {
    id: "settings",
    name: "Settings",
    color: "#6b7280",
    glyph: "S",
    singleInstance: true,
  },
  { id: "music", name: "Music", color: "#ec4899", glyph: "M", singleInstance: true },
  { id: "photos", name: "Photos", color: "#f59e0b", glyph: "P", singleInstance: true },
  {
    id: "calendar",
    name: "Calendar",
    color: "#ef4444",
    glyph: "C",
    singleInstance: true,
  },
  { id: "notes", name: "Notes", color: "#eab308", glyph: "N", singleInstance: false },
  {
    id: "calculator",
    name: "Calculator",
    color: "#8b5cf6",
    glyph: "=",
    singleInstance: true,
  },
  { id: "camera", name: "Camera", color: "#14b8a6", glyph: "O", singleInstance: true },
  // M5 (media program): the native Video player over videod.
  // Indigo — distinct from Calls violet and Calculator purple;
  // glyph is the play triangle's letter stand-in.
  { id: "video", name: "Video", color: "#6366f1", glyph: "▶", singleInstance: true },
  // M10 working title — Kevon picks the final name later.
  // Voice + video are one app (Kevon, 2026-12-04).
  {
    id: "calls",
    name: "Calls",
    color: "#7c3aed",
    glyph: "V",
    singleInstance: true,
  },
  // P7: a real app with its own signed store.hbc (make-bundles.py),
  // not the template — the on-device App Store: featured / browse /
  // search / app pages over the hosted catalog, Install / Update /
  // Uninstall on the existing `sevyn app` path.
  { id: "store", name: "Store", color: "#f97316", glyph: "S", singleInstance: true },
  {
    id: "messages",
    name: "Messages",
    color: "#22c55e",
    glyph: "M",
    singleInstance: true,
  },
  { id: "tokrah", name: "Tokrah", color: "#E52B42", glyph: "T", singleInstance: true },
  // Preinstalled (Kevon 2026-12-29) but never a dock/launcher app:
  // Shell filters MINI_PLAYER_APP_ID out; Music launches it.
  { id: "music-mini-player", name: "Mini Player", color: "#ec4899", glyph: "M", singleInstance: true },
];
