// SevynOS — expo-task-manager honest state (S1, 2026-12-18). No
// task scheduler exists. defineTask is a synchronous top-level API
// (apps call it at module load), so throwing would kill startup; it
// logs loudly and does NOT register — isTaskRegisteredAsync /
// getRegisteredTasksAsync then truthfully report nothing registered.
"use strict";
const { warnUnsupported } = require("./unsupported.js");
module.exports = {
  defineTask: (name) => {
    warnUnsupported(
      "expo-task-manager.defineTask(" + String(name) + ") (task will never run)",
    );
  },
  getRegisteredTasksAsync: () => Promise.resolve([]),
  isTaskRegisteredAsync: () => Promise.resolve(false),
  unregisterTaskAsync: () => Promise.resolve(),
  unregisterAllTasksAsync: () => Promise.resolve(),
};
