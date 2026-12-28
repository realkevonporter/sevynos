// SevynOS expo-sharing: real system Share sheet (Copy/Open-in-Browser), clipboard fallback only if sheet unavailable.
"use strict";
module.exports = {
  isAvailableAsync: async () => true,
  shareAsync: async (url, options) => {
    const text = String(url || "");
    try { const { Share } = require("react-native"); if (Share && typeof Share.share === "function") { await Share.share({ message: text, url: text, title: options && options.dialogTitle }); return; } } catch (e) { if (e && /dismiss|cancel/i.test(String(e.message||e))) return; }
    const S = typeof Sevyn !== "undefined" ? Sevyn : null;
    if (S && typeof S.clipboardWrite === "function") { S.clipboardWrite(text); return; }
    throw new Error("Sharing unavailable: no SevynOS share sheet or clipboard");
  },
};
