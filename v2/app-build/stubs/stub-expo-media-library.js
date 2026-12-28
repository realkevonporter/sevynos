// SevynOS — expo-media-library over the device media roots
// (media-scan.js: /data/photos, Pictures, camera, videos,
// Downloads, Music + /data top level, recursive bounded).
//
// Permissions are granted: it is the user's own library on a
// desktop model, and the scan only ever lists those roots.
// The full export surface Tokrah touches must exist — a missing
// isAvailableAsync threw TypeError in TokrahMediaPicker, which
// read it as permission DENIED and never loaded the grid
// (2026-12-14 GF65). Albums are the root directories; saving
// copies into /data/photos via `sevyn files copy`.
"use strict";
const scan = require("./media-scan.js");

const GRANTED = {
  status: "granted",
  canAskAgain: true,
  granted: true,
  expires: "never",
  accessPrivileges: "all",
};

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
  const opts = options || {};
  const types = opts.mediaType
    ? Array.isArray(opts.mediaType)
      ? opts.mediaType
      : [opts.mediaType]
    : ["photo", "video"];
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

async function getAlbumsAsync() {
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
  const src = String(localUri || "").replace(/^file:\/\//, "");
  if (!src.startsWith("/"))
    throw new Error("media-library: only file:// sources can be saved on SevynOS");
  const filename = src.split("/").pop() || "media";
  const dest = "/data/photos/" + filename;
  if (src !== dest) {
    await scan.hostExec("sevyn files mkdir " + scan.quote("/data/photos"));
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
  isAvailableAsync: () => Promise.resolve(true),
  getPermissionsAsync: () => Promise.resolve({ ...GRANTED }),
  requestPermissionsAsync: () => Promise.resolve({ ...GRANTED }),
  // No limited-access picker on SevynOS: access is all-or-granted.
  presentPermissionsPickerAsync: () => Promise.resolve({ ...GRANTED }),
  getAssetsAsync,
  getAssetInfoAsync,
  createAssetAsync,
  saveToLibraryAsync,
  createAlbumAsync: async (title, asset) => {
    // Albums are directories under /data/photos.
    const dir = "/data/photos/" + String(title || "Album").replace(/\//g, "-");
    await scan.hostExec("sevyn files mkdir " + scan.quote(dir));
    if (asset) {
      const src = String(asset.uri || asset.id || "").replace(/^file:\/\//, "");
      if (src.startsWith("/"))
        await scan.hostExec(
          "sevyn files copy " +
            scan.quote(src) +
            " " +
            scan.quote(dir + "/" + (src.split("/").pop() || "media")),
        );
    }
    return {
      id: dir,
      title: String(title || "Album"),
      assetCount: asset ? 1 : 0,
      type: "album",
    };
  },
  addAssetsToAlbumAsync: async (assets, album) => {
    const dir = typeof album === "object" ? album.id : album;
    for (const asset of [].concat(assets || [])) {
      const src = String(asset.uri || asset.id || "").replace(/^file:\/\//, "");
      if (!src.startsWith("/")) continue;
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
  removeAssetsFromAlbumAsync: () => Promise.resolve(false),
  getAlbumsAsync,
  getAlbumAsync,
  deleteAlbumsAsync: () => Promise.resolve(false),
  // Deleting the user's library files from an app bundle is not
  // offered; Files/Photos own deletion (Trash). Honest false.
  deleteAssetsAsync: () => Promise.resolve(false),
  addListener: () => ({ remove() {} }),
  removeAllListeners: () => {},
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
