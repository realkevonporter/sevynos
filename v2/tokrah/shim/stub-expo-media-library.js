// SevynOS — expo-media-library over the device media roots
// (media-scan.js: /data/photos, Pictures, camera, videos,
// Downloads, Music + /data top level, recursive bounded).
//
// Permissions are gated by the manifest "photos" declaration via
// the host permission verbs (Sevyn.hasPermission / permissionState /
// requestPermission), like location: undeclared or revoked means
// denied, and asset reads/writes reject instead of listing the
// user's library anyway. On a host too old to expose the permission
// verbs the gate cannot run — that warns loud and falls back to the
// desktop model; off-host (no scan surface) permission is denied
// and isAvailableAsync is false. addListener never fires (no media
// change events yet) and warns loud at registration.
// The full export surface Tokrah touches must exist — a missing
// isAvailableAsync threw TypeError in TokrahMediaPicker, which
// read it as permission DENIED and never loaded the grid
// (2026-12-14 GF65). Albums are the root directories; saving
// copies into /data/photos via `sevyn files copy`.
"use strict";
const scan = require("./media-scan.js");
const { warnUnsupported } = require("./unsupported.js");

function host() {
  return typeof Sevyn !== "undefined" && Sevyn ? Sevyn : null;
}
function hostPresent() {
  const S = host();
  return !!(S && (typeof S.execAsync === "function" || typeof S.exec === "function"));
}
function permissionShape(status, canAskAgain) {
  return {
    status,
    canAskAgain,
    granted: status === "granted",
    expires: "never",
    accessPrivileges: status === "granted" ? "all" : "none",
  };
}
// Raw gate state: granted | revoked | never | undeclared |
// unavailable (host has no permission verbs) | offhost.
function gateState() {
  if (!hostPresent()) return "offhost";
  const S = host();
  if (typeof S.permissionState === "function") {
    try {
      const state = S.permissionState("photos");
      if (["granted", "revoked", "never", "undeclared"].includes(state)) return state;
    } catch {}
  }
  if (typeof S.hasPermission === "function") {
    try {
      if (S.hasPermission("photos") === true) return "granted";
      return typeof S.requestPermission === "function" ? "revoked" : "undeclared";
    } catch {}
  }
  return "unavailable";
}
async function getPermissions(writeOnly) {
  if (writeOnly)
    warnUnsupported(
      "expo-media-library write-only permission (SevynOS has one photos permission; read and write share it)",
    );
  const state = gateState();
  if (state === "granted") return permissionShape("granted", true);
  if (state === "revoked") return permissionShape("denied", true);
  if (state === "unavailable") {
    warnUnsupported(
      "expo-media-library permission gate (host exposes no permission verbs; falling back to the desktop model)",
    );
    return permissionShape("granted", true);
  }
  if (state === "offhost")
    warnUnsupported(
      "expo-media-library permissions (no SevynOS host in this runtime; permission is denied)",
    );
  return permissionShape("denied", false);
}
async function requestPermissions(writeOnly) {
  const current = await getPermissions(writeOnly);
  if (current.granted) return current;
  const state = gateState();
  const S = host();
  if (state === "revoked" && S && typeof S.requestPermission === "function") {
    const answer = await S.requestPermission(
      "photos",
      "Media library access",
      "Allow this app to access your photos and media?",
    );
    if (answer === "granted") return permissionShape("granted", true);
    return permissionShape("denied", answer !== "never_ask_again");
  }
  // Undeclared/never/off-host: the app cannot grant itself access.
  return current;
}
async function requirePermission(surface) {
  const permission = await getPermissions(false);
  if (!permission.granted) {
    const error = new Error(
      "expo-media-library." +
        surface +
        ": media library permission is " +
        permission.status +
        " (declare the photos permission and request it first)",
    );
    error.code = "ERR_SEVYNOS_PERMISSION";
    throw error;
  }
}
const mediaListeners = new Set();

function toAsset(a) {
  return {
    id: a.id,
    filename: a.filename,
    uri: a.uri,
    mediaType: a.mediaType,
    width: a.width,
    height: a.height,
    duration: a.duration, // seconds, media-library convention
    creationTime: a.creationTime,
    modificationTime: a.modificationTime,
    albumId: a.albumId,
  };
}

async function getAssetsAsync(options) {
  await requirePermission("getAssetsAsync");
  const opts = options || {};
  for (const key of Object.keys(opts)) {
    if (
      ![
        "first",
        "after",
        "album",
        "sortBy",
        "mediaType",
        "createdAfter",
        "createdBefore",
      ].includes(key)
    )
      warnUnsupported(
        "expo-media-library getAssetsAsync option " + key + " (ignored on SevynOS)",
      );
  }
  const requestedTypes = opts.mediaType
    ? Array.isArray(opts.mediaType)
      ? opts.mediaType
      : [opts.mediaType]
    : ["photo", "video"];
  const types = requestedTypes.filter((type) => {
    if (["photo", "video", "audio", "unknown"].includes(type)) return true;
    warnUnsupported(
      "expo-media-library mediaType '" + String(type) + "' (no such media type; ignored)",
    );
    return false;
  });
  let assets = await scan.scanMedia({ types });
  if (opts.album) {
    const albumId = typeof opts.album === "object" ? opts.album.id : opts.album;
    assets = assets.filter(
      (a) => a.albumId === albumId || a.path.startsWith(albumId + "/"),
    );
  }
  if (opts.createdAfter != null)
    assets = assets.filter((a) => a.creationTime >= opts.createdAfter);
  if (opts.createdBefore != null)
    assets = assets.filter((a) => a.creationTime <= opts.createdBefore);
  // Honour the legacy sort contract Tokrah sends
  // ([[SortBy.creationTime, false]] = newest first). scanMedia's
  // own order is already newest-first, but an explicit ascending
  // request must not silently come back descending.
  const sort = Array.isArray(opts.sortBy) ? opts.sortBy[0] : null;
  if (sort) {
    const field = Array.isArray(sort) ? sort[0] : sort;
    const ascending = Array.isArray(sort) ? sort[1] === true : false;
    const key = {
      creationTime: "creationTime",
      modificationTime: "modificationTime",
      mediaType: "mediaType",
      width: "width",
      height: "height",
      duration: "duration",
    }[field];
    if (!key)
      warnUnsupported(
        "expo-media-library sortBy '" +
          String(field) +
          "' (unsupported sort field; scan order kept)",
      );
    if (key) {
      assets = assets.slice().sort((a, b) => {
        const av = a[key];
        const bv = b[key];
        const cmp =
          typeof av === "string" || typeof bv === "string"
            ? String(av).localeCompare(String(bv))
            : av - bv;
        return ascending ? cmp : -cmp;
      });
    }
  }
  const first =
    Number.isFinite(opts.first) && opts.first >= 0 ? Math.floor(opts.first) : 20;
  let start = 0;
  if (opts.after) {
    const cursorIndex = assets.findIndex((a) => a.id === opts.after);
    // A stale cursor (file deleted between pages) ends pagination
    // instead of restarting at page one and duplicating Recents.
    start = cursorIndex === -1 ? assets.length : cursorIndex + 1;
  }
  const page = assets.slice(start, start + first);
  return {
    assets: page.map(toAsset),
    totalCount: assets.length,
    endCursor: page.length ? page[page.length - 1].id : "",
    hasNextPage: start + first < assets.length,
  };
}

// Tokrah's finish() reads info.localUri and throws on null, so
// this must resolve a real asset for anything the scan handed
// out (and for a bare file:// path under a media root).
async function getAssetInfoAsync(asset) {
  await requirePermission("getAssetInfoAsync");
  const id = typeof asset === "object" && asset ? asset.id || asset.uri : asset;
  const path = String(id || "").replace(/^file:\/\//, "");
  if (!path.startsWith("/")) return null;
  const filename = path.split("/").pop() || "";
  const mediaType = scan.mediaTypeOf(filename);
  const info = await scan.statOne(path);
  if (!info && !(asset && typeof asset === "object" && asset.uri)) return null;
  const base =
    asset && typeof asset === "object" && asset.uri
      ? toAsset({
          id: path,
          filename,
          uri: "file://" + path,
          mediaType: mediaType || asset.mediaType || "unknown",
          width: asset.width || 0,
          height: asset.height || 0,
          duration: asset.duration || 0,
          creationTime: asset.creationTime || 0,
          modificationTime: asset.modificationTime || 0,
          albumId: asset.albumId || path.slice(0, path.lastIndexOf("/")),
        })
      : toAsset({
          id: path,
          filename,
          uri: "file://" + path,
          mediaType: mediaType || "unknown",
          width: 0,
          height: 0,
          duration: 0,
          creationTime: 0,
          modificationTime: 0,
          albumId: path.slice(0, path.lastIndexOf("/")),
        });
  if (info) {
    base.modificationTime = info.mtime * 1000;
    if (!base.creationTime) base.creationTime = info.mtime * 1000;
  }
  return {
    ...base,
    localUri: "file://" + path,
    isFavorite: false,
    isNetworkAsset: false,
    fileSize: info ? info.size : 0,
  };
}

async function getAlbumsAsync(options) {
  await requirePermission("getAlbumsAsync");
  if (options && options.includeSmartAlbums)
    warnUnsupported(
      "expo-media-library includeSmartAlbums (no smart albums on SevynOS; only directory albums are returned)",
    );
  const assets = await scan.scanMedia({ types: ["photo", "video", "audio"] });
  const byDir = new Map();
  for (const a of assets) {
    if (!byDir.has(a.albumId))
      byDir.set(a.albumId, {
        id: a.albumId,
        title: a.albumId.split("/").pop() || a.albumId,
        assetCount: 0,
        type: "album",
      });
    byDir.get(a.albumId).assetCount += 1;
  }
  return Array.from(byDir.values());
}

async function getAlbumAsync(title) {
  const albums = await getAlbumsAsync();
  return albums.find((a) => a.title === title || a.id === title) || null;
}

// Copy a file:// source into /data/photos (the Camera/Photos
// store) and hand back its asset. sevyn-app:// sources live in
// the app's private files dir, whose absolute path the shim
// does not know — that needs a host copy-out verb, so reject
// honestly instead of pretending the save happened.
async function createAssetAsync(localUri) {
  await requirePermission("createAssetAsync");
  const src = String(localUri || "").replace(/^file:\/\//, "");
  if (!src.startsWith("/"))
    throw new Error("media-library: only file:// sources can be saved on SevynOS");
  const filename = src.split("/").pop() || "media";
  const dest = "/data/photos/" + filename;
  if (src !== dest) {
    const mkdirBody = scan.execBody(
      await scan.hostExec("sevyn files mkdir " + scan.quote("/data/photos")),
    );
    if (mkdirBody == null) throw new Error("media-library: save to /data/photos failed");
    const body = scan.execBody(
      await scan.hostExec("sevyn files copy " + scan.quote(src) + " " + scan.quote(dest)),
    );
    if (body == null) throw new Error("media-library: save to /data/photos failed");
  }
  const info = await getAssetInfoAsync(dest);
  return info;
}

async function saveToLibraryAsync(localUri) {
  await createAssetAsync(localUri);
}

module.exports = {
  isAvailableAsync: async () => hostPresent(),
  getPermissionsAsync: (writeOnly) => getPermissions(writeOnly),
  requestPermissionsAsync: (writeOnly) => requestPermissions(writeOnly),
  // No limited-access picker on SevynOS: warns and reports the
  // current gate truth instead of a fabricated grant.
  presentPermissionsPickerAsync: async () => {
    warnUnsupported(
      "expo-media-library.presentPermissionsPickerAsync() (no limited-access picker on SevynOS; reporting current permission)",
    );
    return getPermissions(false);
  },
  getAssetsAsync,
  getAssetInfoAsync,
  createAssetAsync,
  saveToLibraryAsync,
  createAlbumAsync: async (title, asset) => {
    await requirePermission("createAlbumAsync");
    // Albums are directories under /data/photos.
    const dir = "/data/photos/" + String(title || "Album").replace(/\//g, "-");
    const mkdirBody = scan.execBody(
      await scan.hostExec("sevyn files mkdir " + scan.quote(dir)),
    );
    if (mkdirBody == null)
      throw new Error("media-library: creating album " + dir + " failed");
    if (asset) {
      const src = String(asset.uri || asset.id || "").replace(/^file:\/\//, "");
      if (!src.startsWith("/"))
        throw new Error(
          "media-library: only file:// assets can be added to an album on SevynOS",
        );
      const copyBody = scan.execBody(
        await scan.hostExec(
          "sevyn files copy " +
            scan.quote(src) +
            " " +
            scan.quote(dir + "/" + (src.split("/").pop() || "media")),
        ),
      );
      if (copyBody == null)
        throw new Error("media-library: adding asset to album " + dir + " failed");
    }
    return {
      id: dir,
      title: String(title || "Album"),
      assetCount: asset ? 1 : 0,
      type: "album",
    };
  },
  addAssetsToAlbumAsync: async (assets, album) => {
    await requirePermission("addAssetsToAlbumAsync");
    const dir = typeof album === "object" ? album.id : album;
    for (const asset of [].concat(assets || [])) {
      const src = String(asset.uri || asset.id || "").replace(/^file:\/\//, "");
      if (!src.startsWith("/")) {
        warnUnsupported(
          "expo-media-library.addAssetsToAlbumAsync() non-file asset (only file:// assets can be copied into an album; nothing was added)",
        );
        return false;
      }
      const body = scan.execBody(
        await scan.hostExec(
          "sevyn files copy " +
            scan.quote(src) +
            " " +
            scan.quote(dir + "/" + (src.split("/").pop() || "media")),
        ),
      );
      if (body == null) return false;
    }
    return true;
  },
  removeAssetsFromAlbumAsync: async () => {
    warnUnsupported(
      "expo-media-library.removeAssetsFromAlbumAsync() (albums are directories; removal is owned by Files/Photos, nothing was removed)",
    );
    return false;
  },
  getAlbumsAsync,
  getAlbumAsync,
  deleteAlbumsAsync: async () => {
    warnUnsupported(
      "expo-media-library.deleteAlbumsAsync() (album deletion is owned by Files/Photos, nothing was deleted)",
    );
    return false;
  },
  // Deleting the user's library files from an app bundle is not
  // offered; Files/Photos own deletion (Trash). Honest false.
  deleteAssetsAsync: async () => {
    warnUnsupported(
      "expo-media-library.deleteAssetsAsync() (library deletion is owned by Files/Photos, nothing was deleted)",
    );
    return false;
  },
  addListener: (listener) => {
    if (typeof listener !== "function")
      throw new Error("expo-media-library.addListener needs a function");
    warnUnsupported(
      "expo-media-library.addListener() (no media change events on SevynOS yet; this listener will never fire)",
    );
    mediaListeners.add(listener);
    return {
      remove() {
        mediaListeners.delete(listener);
      },
    };
  },
  removeAllListeners: () => {
    mediaListeners.clear();
  },
  // expo-modules-core PermissionStatus enum. Tokrah compares
  // permission results against it (Events header, Add Media
  // gallery flow); a missing export is an instant TypeError on
  // the denied path (2026-12-12 GF65 crashes).
  PermissionStatus: {
    GRANTED: "granted",
    DENIED: "denied",
    UNDETERMINED: "undetermined",
  },
  MediaType: { audio: "audio", photo: "photo", video: "video", unknown: "unknown" },
  SortBy: {
    creationTime: "creationTime",
    modificationTime: "modificationTime",
    mediaType: "mediaType",
    width: "width",
    height: "height",
    duration: "duration",
  },
  AlbumType: { album: "album", moment: "moment", smartAlbum: "smartAlbum" },
};
