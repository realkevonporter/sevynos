// SevynOS expo-task-manager: real registry; tasks run on an interval
// while the app process lives, registrations persist per-app. There
// is no OS background scheduler yet — registering warns loud that
// execution stops when the app exits, and isAvailableAsync reports
// the registry only, not background execution.
"use strict";
const { warnUnsupported } = require("./unsupported.js");
const reg =
  globalThis.__sevynTasks ||
  (globalThis.__sevynTasks = { defs: new Map(), regs: new Map(), timers: new Map() });
function host() {
  return typeof Sevyn !== "undefined" && Sevyn ? Sevyn : null;
}
function persist() {
  const S = host();
  if (S && typeof S.appFileWrite === "function") {
    S.appFileWrite("expo-tasks.json", JSON.stringify([...reg.regs.values()]));
  } else {
    warnUnsupported(
      "expo-task-manager registration persistence (no host app-file verb; registrations live in memory for this process)",
    );
  }
}
function load() {
  try {
    const S = host();
    if (S && typeof S.appFileRead === "function") {
      const raw = S.appFileRead("expo-tasks.json");
      if (raw) for (const r of JSON.parse(raw)) reg.regs.set(r.taskName, r);
    }
  } catch {}
}
load();
async function runTask(name) {
  const registration = reg.regs.get(name);
  const fn = reg.defs.get(name);
  if (!registration || !fn) return false;
  try {
    await fn({
      data: registration.options && registration.options.data,
      error: null,
    });
    return true;
  } catch (error) {
    const S = host();
    if (S && typeof S.log === "function")
      S.log("[task-manager] " + name + " failed: " + error);
    console.error("[expo-task-manager] " + name + " failed:", error);
    return false;
  }
}
function schedule(name) {
  clearInterval(reg.timers.get(name));
  const registration = reg.regs.get(name);
  if (!registration) return;
  const minutes = Math.max(
    1,
    (registration.options && registration.options.minimumInterval) || 15,
  );
  const timer = setInterval(() => {
    runTask(name);
  }, minutes * 60000);
  if (timer.unref) timer.unref();
  reg.timers.set(name, timer);
}
module.exports = {
  defineTask: (name, fn) => {
    if (!name || typeof fn !== "function")
      throw new Error("expo-task-manager.defineTask needs a name and a function");
    reg.defs.set(String(name), fn);
    if (reg.regs.has(String(name))) schedule(String(name));
  },
  isAvailableAsync: async () => true,
  getRegisteredTasksAsync: async () =>
    [...reg.regs.values()].map((r) => ({
      taskName: r.taskName,
      taskType: r.taskType || "background",
      options: r.options || {},
    })),
  isTaskRegisteredAsync: async (name) => reg.regs.has(String(name)),
  unregisterTaskAsync: async (name) => {
    const key = String(name);
    if (!reg.regs.has(key))
      warnUnsupported(
        "expo-task-manager.unregisterTaskAsync('" +
          key +
          "') (no such registered task; nothing was unregistered)",
      );
    reg.regs.delete(key);
    clearInterval(reg.timers.get(key));
    reg.timers.delete(key);
    persist();
  },
  unregisterAllTasksAsync: async () => {
    reg.regs.clear();
    for (const timer of reg.timers.values()) clearInterval(timer);
    reg.timers.clear();
    persist();
  },
  _register: (name, options, taskType) => {
    if (!name) throw new Error("expo-task-manager: task name is required");
    const opts = options || {};
    if (
      opts.minimumInterval !== undefined &&
      (!Number.isFinite(Number(opts.minimumInterval)) ||
        Number(opts.minimumInterval) <= 0)
    )
      throw new Error("expo-task-manager: minimumInterval must be > 0 minutes");
    reg.regs.set(String(name), {
      taskName: String(name),
      options: opts,
      taskType: taskType || "background",
    });
    persist();
    schedule(String(name));
    warnUnsupported(
      "expo-task-manager OS background scheduling for '" +
        String(name) +
        "' (no OS scheduler yet; the task runs on an interval only while the app process lives)",
    );
  },
  // Run one registered+defined task now. Returns false when the task
  // is not registered, not defined in this process, or throws.
  _runTaskNow: runTask,
  _registeredNames: () => [...reg.regs.keys()],
};
