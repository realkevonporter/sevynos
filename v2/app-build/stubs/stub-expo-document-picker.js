// SevynOS — expo-document-picker over the device roots
// (media-scan.js). Tokrah picks audio/* (chat attach, editor,
// catalog); other mime filters scan the full media roots.
// Selection rides the Genesis inline menu (filename list,
// interim until a host picker surface exists). The old stub
// always cancelled, so every attach tap did nothing.
"use strict";
const scan = require("./media-scan.js");

function mimeMatches(mimeType, filters) {
  return filters.some((f) => {
    if (f === "*/*" || f === "*") return true;
    if (f.endsWith("/*")) return mimeType.startsWith(f.slice(0, -1));
    return mimeType === f;
  });
}

async function getDocumentAsync(options) {
  const opts = options || {};
  const filters = opts.type
    ? Array.isArray(opts.type)
      ? opts.type
      : [opts.type]
    : ["*/*"];
  const audioOnly = filters.every((f) => f === "audio/*" || f.startsWith("audio/"));
  const scanned = await scan.scanMedia(
    audioOnly
      ? { types: ["audio"], roots: scan.AUDIO_ROOTS }
      : { types: null, roots: scan.MEDIA_ROOTS },
  );
  const assets = scanned.filter((a) => mimeMatches(a.mimeType, filters));
  const picked = await scan.pickFromMenu(assets);
  if (!picked) return { canceled: true, assets: [] };
  return {
    canceled: false,
    assets: [
      {
        uri: picked.uri,
        name: picked.filename,
        size: picked.fileSize,
        mimeType: picked.mimeType,
        lastModified: picked.modificationTime,
      },
    ],
  };
}

module.exports = {
  getDocumentAsync,
  types: {
    all: "*/*",
    images: "image/*",
    audio: "audio/*",
    video: "video/*",
    pdf: "application/pdf",
  },
};
