// SevynOS — expo-screen-capture honest reject (S1, 2026-12-18).
// Capture is NOT prevented on SevynOS; the old stub resolved
// preventScreenCaptureAsync() anyway — a privacy lie. It now rejects.
// allowScreenCaptureAsync resolves because capture genuinely is
// allowed (the truthful current state). Screenshot listeners never
// fire and say so loudly.
"use strict";
const { rejectUnsupported, warnUnsupported } = require("./unsupported.js");
module.exports = {
  isAvailableAsync: () => Promise.resolve(false),
  addScreenshotListener: () => {
    warnUnsupported("expo-screen-capture.addScreenshotListener() (never fires)");
    return { remove() {} };
  },
  preventScreenCaptureAsync: () =>
    rejectUnsupported("expo-screen-capture.preventScreenCaptureAsync()"),
  allowScreenCaptureAsync: () => Promise.resolve(),
};
