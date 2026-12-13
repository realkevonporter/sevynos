// SevynOS — expo-media-library over /data/photos + /data/camera
// (W7 Wave E): getAssetsAsync lists real files via `sevyn files
// list`; permissions granted (user's own library, desktop model).
// Albums/write/delete stay honest no-ops until a media daemon.
"use strict";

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
function execOk(raw) {
  return typeof raw === "string" && !/^ERR/.test(raw) && !/^[1-9][0-9]*\n/.test(raw);
}

const DIRS = ["/data/photos", "/data/camera"];
const EXT = {
  photo: /\.(jpe?g|png|webp|gif|bmp)$/i,
  video: /\.(mp4|mov|webm|mkv)$/i,
  audio: /\.(mp3|m4a|wav|ogg)$/i,
};
async function listAssets(options) {
  const types = (options && options.mediaType) || ["photo", "video"];
  const wanted = Array.isArray(types) ? types : [types];
  const assets = [];
  for (const dir of DIRS) {
    const raw = await hostExec("sevyn files list " + dir);
    if (!execOk(raw)) continue;
    const body = raw.replace(/^0\n/, "");
    for (const name of body
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)) {
      const mediaType = EXT.photo.test(name)
        ? "photo"
        : EXT.video.test(name)
          ? "video"
          : EXT.audio.test(name)
            ? "audio"
            : null;
      if (!mediaType || !wanted.includes(mediaType)) continue;
      assets.push({
        id: dir + "/" + name,
        filename: name,
        uri: "file://" + dir + "/" + name,
        mediaType,
        width: 0,
        height: 0,
        duration: 0,
        creationTime: 0,
        modificationTime: 0,
        albumId: dir,
      });
    }
  }
  const first = (options && options.first) || 20;
  const start =
    options && options.after
      ? Math.max(0, assets.findIndex((a) => a.id === options.after) + 1)
      : 0;
  const page = assets.slice(start, start + first);
  return {
    assets: page,
    totalCount: assets.length,
    endCursor: page.length ? page[page.length - 1].id : "",
    hasNextPage: start + first < assets.length,
  };
}

module.exports = {
  getPermissionsAsync: () =>
    Promise.resolve({
      status: "granted",
      canAskAgain: true,
      granted: true,
      accessPrivileges: "all",
    }),
  requestPermissionsAsync: () =>
    Promise.resolve({
      status: "granted",
      canAskAgain: true,
      granted: true,
      accessPrivileges: "all",
    }),
  getAssetsAsync: listAssets,
  getAssetInfoAsync: () => Promise.resolve(null),
  createAssetAsync: () => Promise.resolve(null),
  saveToLibraryAsync: () => Promise.resolve(),
  createAlbumAsync: () => Promise.resolve(null),
  getAlbumsAsync: () => Promise.resolve([]),
  deleteAssetsAsync: () => Promise.resolve(true),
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
};
