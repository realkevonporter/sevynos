// SevynOS — expo-widgets honest drop (S1, 2026-12-18). No widget
// host exists. updateSnapshot is a synchronous void API, so it stays
// void (throwing would crash fire-and-forget callers) but logs
// loudly that the snapshot was dropped — never silently.
"use strict";
const { warnUnsupported } = require("./unsupported.js");
module.exports = {
  createWidget: (name) => ({
    updateSnapshot: () => {
      warnUnsupported(
        "expo-widgets updateSnapshot(" +
          String(name || "widget") +
          ") (dropped, no widget host)",
      );
    },
    updateTimeline: () => {
      warnUnsupported(
        "expo-widgets updateTimeline(" +
          String(name || "widget") +
          ") (dropped, no widget host)",
      );
    },
  }),
};
