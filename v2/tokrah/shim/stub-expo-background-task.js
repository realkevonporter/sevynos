// SevynOS — expo-background-task honest reject (S1, 2026-12-18).
// No background scheduler exists; register rejects and status
// truthfully reports RESTRICTED. Unregister resolves: nothing was
// ever registered, so there is nothing to remove.
"use strict";
const { rejectUnsupported } = require("./unsupported.js");
module.exports = {
  registerTaskAsync: () => rejectUnsupported("expo-background-task.registerTaskAsync()"),
  unregisterTaskAsync: () => Promise.resolve(),
  getStatusAsync: () => Promise.resolve(0),
  BackgroundTaskStatus: { RESTRICTED: 0, AVAILABLE: 1 },
};
