// SevynOS expo-sharing over the system Share sheet (RN Share).
// isAvailableAsync is honest: true only when a real share sheet is
// reachable. When it is not, shareAsync falls back to copying the
// URL to the clipboard ONLY with a loud warning — it never resolves
// as if a share happened. mimeType/UTI are not honored by the sheet
// and warn loud when passed.
"use strict";
const { warnUnsupported } = require("./unsupported.js");

function shareSheet() {
  try {
    const { Share } = require("react-native");
    if (Share && typeof Share.share === "function") return Share;
  } catch {}
  return null;
}

module.exports = {
  isAvailableAsync: async () => !!shareSheet(),
  shareAsync: async (url, options) => {
    const text = String(url || "");
    if (!text) throw new Error("expo-sharing.shareAsync needs a URL to share");
    const opts = options || {};
    if (opts.mimeType !== undefined)
      warnUnsupported(
        "expo-sharing mimeType (the SevynOS share sheet does not filter by mimeType; ignored)",
      );
    if (opts.UTI !== undefined)
      warnUnsupported(
        "expo-sharing UTI (the SevynOS share sheet does not filter by UTI; ignored)",
      );
    if (opts.anchor !== undefined)
      warnUnsupported("expo-sharing anchor (ignored on SevynOS)");
    const Share = shareSheet();
    if (Share) {
      try {
        await Share.share({
          message: text,
          url: text,
          title: opts.dialogTitle,
        });
        return;
      } catch (error) {
        if (error && /dismiss|cancel/i.test(String(error.message || error))) return; // User dismissed the sheet: expo resolves void.
        throw error;
      }
    }
    const S = typeof Sevyn !== "undefined" ? Sevyn : null;
    if (S && typeof S.clipboardWrite === "function") {
      warnUnsupported(
        "expo-sharing.shareAsync() share sheet (unavailable in this runtime; the URL was copied to the clipboard instead of shared)",
      );
      S.clipboardWrite(text);
      return;
    }
    throw new Error(
      "Sharing unavailable: no SevynOS share sheet or clipboard in this runtime",
    );
  },
};
