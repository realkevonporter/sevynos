// SevynOS — expo-sharing (W7 Wave E). No system share sheet yet;
// sharing copies the URL/text to the host clipboard (real, shared
// with TextInput paste) so the user can paste it anywhere.
"use strict";
module.exports = {
  shareAsync: async (url, options) => {
    const text = String(options && options.dialogTitle ? url : url);
    if (
      typeof Sevyn !== "undefined" &&
      Sevyn &&
      typeof Sevyn.clipboardWrite === "function"
    ) {
      Sevyn.clipboardWrite(text);
      return;
    }
    throw new Error("Sharing unavailable: no SevynOS host clipboard");
  },
  isAvailableAsync: () =>
    Promise.resolve(
      typeof Sevyn !== "undefined" &&
        !!Sevyn &&
        typeof Sevyn.clipboardWrite === "function",
    ),
};
