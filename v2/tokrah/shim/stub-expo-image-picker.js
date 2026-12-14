// SevynOS — expo-image-picker over the device media roots
// (media-scan.js). Permissions are granted (user's own library,
// desktop model) with the granted field Tokrah checks — the old
// stub denied without it, so EditorView toasted "Photo access
// needed" and Browse-all silently did nothing (2026-12-14).
//
// launchImageLibraryAsync scans the media roots and offers the
// newest files in a Genesis inline menu (filename list, interim
// until a host picker surface exists; Tokrah's own grid over
// media-library is the main flow). Single selection only — the
// menu picks one item. launchCameraAsync captures a real JPEG
// through camd (`sevyn camera capture <path>`).
"use strict";
const scan = require("./media-scan.js");

const GRANTED = {
  status: "granted",
  canAskAgain: true,
  granted: true,
  accessPrivileges: "all",
};

function toPickerAsset(a) {
  return {
    uri: a.uri,
    assetId: a.id,
    width: a.width,
    height: a.height,
    type: a.mediaType === "photo" ? "image" : a.mediaType,
    fileName: a.filename,
    fileSize: a.fileSize,
    mimeType: a.mimeType,
    // image-picker duration is milliseconds (media-library: s).
    duration: a.duration ? a.duration * 1000 : null,
    exif: null,
    base64: null,
  };
}

function wantedTypes(options) {
  const opts = options || {};
  const raw = opts.mediaTypes || opts.mediaType || null;
  const list = raw ? (Array.isArray(raw) ? raw : [raw]) : [];
  const types = [];
  for (const t of list) {
    const s = String(t).toLowerCase();
    if (s.includes("image") || s === "photo" || s === "photos") types.push("photo");
    else if (s.includes("video")) types.push("video");
    else if (s === "all") types.push("photo", "video");
  }
  // Legacy MediaTypeOptions values arrive as "Images"/"Videos"/"All".
  if (!types.length && opts.mediaTypes == null && opts.mediaType == null)
    return ["photo", "video"];
  return types.length ? Array.from(new Set(types)) : ["photo", "video"];
}

async function launchImageLibraryAsync(options) {
  const assets = await scan.scanMedia({ types: wantedTypes(options) });
  const picked = await scan.pickFromMenu(assets);
  if (!picked) return { canceled: true, assets: [] };
  return { canceled: false, assets: [toPickerAsset(picked)] };
}

async function launchCameraAsync() {
  const path = "/data/camera/tokrah-" + Date.now() + ".jpg";
  await scan.hostExec("sevyn files mkdir " + scan.quote("/data/camera"));
  const body = scan.execBody(
    await scan.hostExec("sevyn camera capture " + scan.quote(path)),
  );
  const info = body == null ? null : await scan.statOne(path);
  if (!info) return { canceled: true, assets: [] };
  return {
    canceled: false,
    assets: [
      toPickerAsset({
        id: path,
        uri: "file://" + path,
        filename: path.split("/").pop(),
        mediaType: "photo",
        mimeType: "image/jpeg",
        width: 0,
        height: 0,
        duration: 0,
        fileSize: info.size,
      }),
    ],
  };
}

module.exports = {
  launchImageLibraryAsync,
  launchCameraAsync,
  getMediaLibraryPermissionsAsync: () => Promise.resolve({ ...GRANTED }),
  requestMediaLibraryPermissionsAsync: () => Promise.resolve({ ...GRANTED }),
  getCameraPermissionsAsync: () => Promise.resolve({ ...GRANTED }),
  requestCameraPermissionsAsync: () => Promise.resolve({ ...GRANTED }),
  getPendingResultAsync: () => Promise.resolve(null),
  MediaTypeOptions: { All: "All", Videos: "Videos", Images: "Images" },
  MediaType: { Images: "images", Videos: "videos", All: "all" },
  ImagePickerAsset: {},
  PermissionStatus: {
    GRANTED: "granted",
    DENIED: "denied",
    UNDETERMINED: "undetermined",
  },
};
