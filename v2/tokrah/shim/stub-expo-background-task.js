// SevynOS expo-background-task over the real task registry.
// Honest status: there is no OS background scheduler yet, so
// getStatusAsync reports RESTRICTED (not AVAILABLE) with a loud
// warning. Registering still works as an interval while the app
// process lives (warned at registration). triggerTaskWorkerFor-
// TestingAsync really runs the registered+defined tasks now and
// reports whether any ran successfully — it never resolves true
// for work that did not happen.
"use strict";
const TM = require("./stub-expo-task-manager.js");
const { warnUnsupported } = require("./unsupported.js");

const BackgroundTaskStatus = { RESTRICTED: 0, AVAILABLE: 1 };
module.exports = {
  registerTaskAsync: async (name, options) => {
    TM._register(name, options, "background");
  },
  unregisterTaskAsync: (name) => TM.unregisterTaskAsync(name),
  getStatusAsync: async () => {
    warnUnsupported(
      "expo-background-task OS scheduling (no OS background scheduler on SevynOS yet; status is RESTRICTED, registered tasks run only while the app lives)",
    );
    return BackgroundTaskStatus.RESTRICTED;
  },
  triggerTaskWorkerForTestingAsync: async () => {
    const names = TM._registeredNames();
    if (!names.length) {
      warnUnsupported(
        "expo-background-task.triggerTaskWorkerForTestingAsync() (no background tasks are registered; nothing ran)",
      );
      return false;
    }
    let ran = 0;
    for (const name of names) {
      if (await TM._runTaskNow(name)) ran += 1;
      else
        warnUnsupported(
          "expo-background-task.triggerTaskWorkerForTestingAsync() task '" +
            name +
            "' (not defined in this process or it threw; it did not complete)",
        );
    }
    return ran > 0;
  },
  BackgroundTaskStatus,
  BackgroundTaskResult: { Success: 1, Failed: 2 },
};
