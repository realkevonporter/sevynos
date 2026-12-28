// SevynOS — shared device-media scan for the expo-media-library /
// expo-image-picker / expo-document-picker shims.
//
// The scan rides the sevyn CLI, the only filesystem surface an app
// bundle gets: `sevyn files list <dir>` prints one entry per line
// as "<type> <name>" (f = file, d = directory, l = link — see
// cmd_files_list in v2/update/sevyn.c), and `sevyn files stat
// <path>...` prints "<size>\t<mtime-epoch>\t<type>\t<path>" per
// path. Sevyn.exec/execAsync prefix the exit code as the first
// line ("0\n..."). The Wave-E shim treated list lines as bare
// filenames, so every uri came out as "file:///data/photos/f
// photo.jpg" — parseListOutput below is the real contract, and
// test-stub-media-picker.js pins it against that format.
//
// Roots mirror the system apps and the Files favourites: Photos
// scans /data/photos + /data/Pictures, Video adds /data/videos,
// Files exposes Desktop/Documents/Downloads/Music/Pictures, and
// Camera saves to /data/photos and /data/camera. Mounted removable
// volumes live under /media/<label>, so Recents includes them too;
// the scan bounds below keep a large stick from turning the picker
// into an unbounded walk. /data itself is top-level only
// (recursing it would walk app-data and every system store).
"use strict";

const MEDIA_ROOTS = [
  { dir: "/data/photos", recursive: true },
  { dir: "/data/Pictures", recursive: true },
  { dir: "/data/camera", recursive: true },
  { dir: "/data/videos", recursive: true },
  { dir: "/data/Downloads", recursive: true },
  { dir: "/data/Desktop", recursive: true },
  { dir: "/data/Documents", recursive: true },
  { dir: "/data/Music", recursive: true },
  { dir: "/media", recursive: true },
  { dir: "/data", recursive: false },
];
const AUDIO_ROOTS = [
  { dir: "/data/Music", recursive: true },
  { dir: "/data/Downloads", recursive: true },
  { dir: "/data/Desktop", recursive: true },
  { dir: "/data/Documents", recursive: true },
  { dir: "/media", recursive: true },
  { dir: "/data", recursive: false },
];

// Bounds for the recursive scan (the photos-lib precedent).
const SCAN_MAX_DEPTH = 3;
const SCAN_MAX_LIST_CALLS = 96;
const SCAN_MAX_FILES = 2000;
// The host exec tokenizer caps a command at 64 tokens. A stat call
// already spends three ("sevyn", "files", "stat"), so batches must
// stay comfortably below that or trailing paths are silently lost.
const STAT_BATCH = 32;

const MIME = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  heic: "image/heic",
  heif: "image/heif",
  avif: "image/avif",
  mp4: "video/mp4",
  m4v: "video/x-m4v",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  "3gp": "video/3gpp",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/opus",
  flac: "audio/flac",
  pdf: "application/pdf",
  txt: "text/plain",
  json: "application/json",
  zip: "application/zip",
};
const PHOTO_EXTS = ["jpg", "jpeg", "png", "webp", "gif", "bmp", "heic", "heif", "avif"];
const VIDEO_EXTS = ["mp4", "m4v", "mov", "webm", "mkv", "avi", "3gp"];
const AUDIO_EXTS = ["mp3", "m4a", "aac", "wav", "ogg", "oga", "opus", "flac"];

function extensionOf(name) {
  const dot = String(name).lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return String(name)
    .slice(dot + 1)
    .toLowerCase();
}
function mediaTypeOf(name) {
  const ext = extensionOf(name);
  if (PHOTO_EXTS.includes(ext)) return "photo";
  if (VIDEO_EXTS.includes(ext)) return "video";
  if (AUDIO_EXTS.includes(ext)) return "audio";
  return null;
}
function mimeOf(name) {
  return MIME[extensionOf(name)] || "application/octet-stream";
}

function hostExec(cmd) {
  if (typeof Sevyn !== "undefined" && Sevyn && typeof Sevyn.execAsync === "function")
    return Sevyn.execAsync(cmd);
  if (typeof Sevyn !== "undefined" && Sevyn && typeof Sevyn.exec === "function")
    return Promise.resolve(Sevyn.exec(cmd));
  return Promise.resolve(null);
}
function quote(s) {
  return (
    '"' +
    String(s)
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\$/g, "\\$")
      .replace(/`/g, "\\`") +
    '"'
  );
}
// exec/execAsync reply shape: "<exit-code>\n<stdout>", or an
// "ERR ..." line when the host could not run the command at all.
function execBody(raw) {
  if (typeof raw !== "string" || raw.startsWith("ERR")) return null;
  const nl = raw.indexOf("\n");
  const code = nl === -1 ? raw : raw.slice(0, nl);
  if (!/^\d+$/.test(code.trim())) return raw; // no prefix: bare stdout
  if (code.trim() !== "0") return null;
  return nl === -1 ? "" : raw.slice(nl + 1);
}

// Parse `sevyn files list` stdout: "<type> <name>" per line.
// Names may contain spaces; only the 2-char prefix is stripped.
function parseListOutput(body) {
  const out = [];
  for (const line of String(body || "").split("\n")) {
    if (!line) continue;
    const m = line.match(/^([fdl?]) (.*)$/);
    if (m) out.push({ type: m[1], name: m[2] });
    else out.push({ type: "f", name: line }); // pre-contract fallback
  }
  return out;
}

// Parse `sevyn files stat` stdout: "<size>\t<mtime>\t<type>\t<path>".
function parseStatOutput(body) {
  const out = new Map();
  for (const line of String(body || "").split("\n")) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 4) continue;
    const size = Number(parts[0]);
    const mtime = Number(parts[1]);
    out.set(parts.slice(3).join("\t"), {
      size: Number.isFinite(size) ? size : 0,
      mtime: Number.isFinite(mtime) ? mtime : 0,
      type: parts[2],
    });
  }
  return out;
}

async function statPaths(paths) {
  const stats = new Map();
  for (let i = 0; i < paths.length; i += STAT_BATCH) {
    const batch = paths.slice(i, i + STAT_BATCH);
    const raw = await hostExec("sevyn files stat " + batch.map(quote).join(" "));
    const body = execBody(raw);
    if (body == null) continue; // old nightly without the verb: sizes stay 0
    for (const [path, info] of parseStatOutput(body)) stats.set(path, info);
  }
  return stats;
}

// Scan the roots for files whose media type is in `types`
// (["photo","video","audio"]), or every file when types is null
// (document picker). Returns assets newest-first:
// {id, path, filename, uri, mediaType, mimeType, fileSize,
//  creationTime, modificationTime, albumId} — times in ms.
// width/height/duration stay 0: no probe verb exists yet and
// Tokrah clamps 0 dimensions; faking them would be worse.
async function scanMedia(options) {
  const opts = options || {};
  const types = opts.types || null;
  const roots = opts.roots || MEDIA_ROOTS;
  const found = new Map(); // path -> asset (dedupe across roots)
  let listCalls = 0;
  const queue = roots.map((r) => ({ dir: r.dir, depth: 0, recursive: r.recursive }));
  while (queue.length && listCalls < SCAN_MAX_LIST_CALLS) {
    const { dir, depth, recursive } = queue.shift();
    listCalls += 1;
    const body = execBody(await hostExec("sevyn files list " + quote(dir)));
    if (body == null) continue;
    for (const entry of parseListOutput(body)) {
      if (!entry.name || entry.name.startsWith(".")) continue;
      const path = dir + "/" + entry.name;
      if (entry.type === "d") {
        if (recursive && depth < SCAN_MAX_DEPTH)
          queue.push({ dir: path, depth: depth + 1, recursive });
        continue;
      }
      if (entry.type !== "f") continue; // links/other: never follow
      const mediaType = mediaTypeOf(entry.name);
      if (types && (!mediaType || !types.includes(mediaType))) continue;
      if (found.has(path) || found.size >= SCAN_MAX_FILES) continue;
      found.set(path, {
        id: path,
        path,
        filename: entry.name,
        uri: "file://" + path,
        mediaType: mediaType || "unknown",
        mimeType: mimeOf(entry.name),
        width: 0,
        height: 0,
        duration: 0,
        fileSize: 0,
        creationTime: 0,
        modificationTime: 0,
        albumId: dir,
      });
    }
  }
  const assets = Array.from(found.values());
  const stats = await statPaths(assets.map((a) => a.path));
  for (const asset of assets) {
    const info = stats.get(asset.path);
    if (info) {
      asset.fileSize = info.size;
      asset.modificationTime = info.mtime * 1000;
      asset.creationTime = info.mtime * 1000;
    }
  }
  // Newest first; undated (no stat) last, name-desc within a tie
  // (camera-<epoch-ms> names sort chronologically that way).
  assets.sort((a, b) => {
    if (b.modificationTime !== a.modificationTime)
      return b.modificationTime - a.modificationTime;
    if (a.filename < b.filename) return 1;
    if (a.filename > b.filename) return -1;
    return 0;
  });
  return assets;
}

async function statOne(path) {
  const stats = await statPaths([path]);
  return stats.get(path) || null;
}

// Imperative single-file selection over the Genesis inline menu
// (the Files context-menu precedent): items are filenames, the
// pick comes back through Sevyn.onMenuPick with menu "inline",
// a click-away through onMenuDismiss. Resolves the picked asset
// or null (cancelled / no menu surface / nothing to pick).
// Interim until a real host picker surface exists; the Tokrah
// grid over media-library is the main flow.
const MENU_MAX_ITEMS = 30;
function pickFromMenu(assets) {
  return new Promise((resolve) => {
    if (
      !assets.length ||
      typeof Sevyn === "undefined" ||
      !Sevyn ||
      typeof Sevyn.openMenu !== "function" ||
      typeof Sevyn.onMenuPick !== "function"
    ) {
      resolve(null);
      return;
    }
    const shown = assets.slice(0, MENU_MAX_ITEMS);
    let settled = false;
    const finish = (asset) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(asset);
    };
    const timer = setTimeout(() => finish(null), 5 * 60 * 1000);
    if (timer && typeof timer.unref === "function") timer.unref();
    Sevyn.onMenuPick((ev) => {
      if (!ev || ev.menu !== "inline") return;
      const idx = Number(String(ev.item || "").replace(/^media-pick-/, ""));
      finish(Number.isInteger(idx) && shown[idx] ? shown[idx] : null);
    });
    if (typeof Sevyn.onMenuDismiss === "function")
      Sevyn.onMenuDismiss((ev) => {
        if (ev && ev.menu === "inline") finish(null);
      });
    const items = shown.map((asset, i) => ({
      id: "media-pick-" + i,
      label: asset.filename,
    }));
    let ok = false;
    try {
      ok = Sevyn.openMenu({ items, x: 80, y: 80 });
    } catch (e) {
      ok = false;
    }
    if (!ok) finish(null);
  });
}

module.exports = {
  MEDIA_ROOTS,
  AUDIO_ROOTS,
  MIME,
  extensionOf,
  mediaTypeOf,
  mimeOf,
  hostExec,
  quote,
  execBody,
  parseListOutput,
  parseStatOutput,
  scanMedia,
  statOne,
  pickFromMenu,
};
