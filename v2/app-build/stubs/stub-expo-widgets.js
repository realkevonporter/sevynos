// SevynOS expo-widgets: snapshots/timelines persisted per-app for a
// shell widget host. There is no shell widget host proof yet, so
// reload() warns loud instead of silently doing nothing, and a
// widget component passed to createWidget warns that the shell does
// not render it — only the snapshot/timeline payload is stored
// (and readable back via getSnapshot, across restarts when the host
// app-file verbs exist).
"use strict";
const { warnUnsupported } = require("./unsupported.js");

function host() {
  return typeof Sevyn !== "undefined" && Sevyn ? Sevyn : null;
}
function fileKey(name) {
  return "expo-widget-" + String(name).replace(/[^A-Za-z0-9_-]/g, "_") + ".json";
}
function save(name, kind, payload) {
  // Serialize first: a circular payload must throw before any state
  // claims the snapshot was stored.
  const record = {
    name: String(name || "widget"),
    kind,
    payload,
    updatedAt: Date.now(),
  };
  const serialized = JSON.stringify(record);
  globalThis.__sevynWidgets = globalThis.__sevynWidgets || {};
  globalThis.__sevynWidgets[record.name] = record;
  const S = host();
  if (S && typeof S.appFileWrite === "function") {
    S.appFileWrite(fileKey(record.name), serialized);
  } else {
    warnUnsupported(
      "expo-widgets snapshot persistence (no host app-file verb; stored in memory only for this process)",
    );
  }
  return record;
}
function load(name) {
  const key = String(name || "widget");
  const memory = (globalThis.__sevynWidgets || {})[key];
  if (memory) return memory;
  const S = host();
  if (S && typeof S.appFileRead === "function") {
    try {
      const raw = S.appFileRead(fileKey(key));
      if (raw) return JSON.parse(raw);
    } catch {}
  }
  return null;
}

module.exports = {
  createWidget: (name, component) => {
    const widgetName = String(name || "widget");
    if (component !== undefined)
      warnUnsupported(
        "expo-widgets widget component for '" +
          widgetName +
          "' (no shell widget host renders components yet; only snapshot/timeline payloads are stored)",
      );
    return {
      name: widgetName,
      updateSnapshot: (payload) => save(widgetName, "snapshot", payload),
      updateTimeline: (entries) => {
        if (!Array.isArray(entries))
          throw new Error("expo-widgets updateTimeline needs an entries array");
        return save(widgetName, "timeline", entries);
      },
      reload: () => {
        warnUnsupported(
          "expo-widgets reload() for '" +
            widgetName +
            "' (no shell widget host to reload yet; the stored snapshot is unchanged)",
        );
      },
      getSnapshot: () => load(widgetName),
    };
  },
  reloadAllWidgets: () => {
    warnUnsupported(
      "expo-widgets reloadAllWidgets() (no shell widget host to reload yet)",
    );
  },
};
