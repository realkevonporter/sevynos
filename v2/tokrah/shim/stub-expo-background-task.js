// SevynOS expo-background-task over the real task registry (runs while app lives; persisted registration).
"use strict";
const TM = require("./stub-expo-task-manager.js");
module.exports = {
  registerTaskAsync: async (name, options) => { TM._register(name, options, "background"); },
  unregisterTaskAsync: (name) => TM.unregisterTaskAsync(name),
  getStatusAsync: async () => 1,
  triggerTaskWorkerForTestingAsync: async () => true,
  BackgroundTaskStatus: { RESTRICTED:0, AVAILABLE:1 },
  BackgroundTaskResult: { Success:1, Failed:2 },
};
