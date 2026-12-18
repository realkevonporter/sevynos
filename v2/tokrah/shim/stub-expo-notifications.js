// SevynOS — expo-notifications (S1, 2026-12-18). No push service or
// notification daemon exists. Truthful state:
//  * Permissions are NOT granted: get reports undetermined, request
//    reports denied (no system prompt exists to grant them). The old
//    always-granted claim is gone.
//  * Push tokens reject instead of resolving an empty string a caller
//    might register with a server.
//  * Local scheduled notifications ARE real while the app runs
//    (timers fire received-listeners + handler) and keep working,
//    but they do NOT survive app exit — scheduling warns once, and
//    repeating/calendar triggers (which imply persistence) reject.
//  * Badge set resolves false (no system badge), dismiss resolves
//    (nothing is presented to dismiss), channel creation resolves
//    null (no channel was created).
"use strict";
const { rejectUnsupported, warnUnsupported } = require("./unsupported.js");
let seq = 0;
const scheduled = new Map(),
  received = new Set(),
  responses = new Set();
let handler = null,
  lastResponse = null;
function fire(id, content) {
  const notification = {
    request: { identifier: id, content: content || {}, trigger: null },
    date: Date.now(),
  };
  if (handler && handler.handleNotification) handler.handleNotification(notification);
  received.forEach((fn) => {
    try {
      fn(notification);
    } catch {}
  });
}
module.exports = {
  getPermissionsAsync: () =>
    Promise.resolve({ status: "undetermined", canAskAgain: false, granted: false }),
  requestPermissionsAsync: () =>
    Promise.resolve({ status: "denied", canAskAgain: false, granted: false }),
  getExpoPushTokenAsync: () =>
    rejectUnsupported("expo-notifications.getExpoPushTokenAsync() (no push service)"),
  getDevicePushTokenAsync: () =>
    rejectUnsupported("expo-notifications.getDevicePushTokenAsync() (no push service)"),
  setNotificationHandler: (h) => {
    handler = h;
  },
  addNotificationReceivedListener: (fn) => {
    received.add(fn);
    return {
      remove() {
        received.delete(fn);
      },
    };
  },
  addNotificationResponseReceivedListener: (fn) => {
    responses.add(fn);
    return {
      remove() {
        responses.delete(fn);
      },
    };
  },
  scheduleNotificationAsync: (request) => {
    const trigger = request && request.trigger;
    if (
      trigger &&
      (trigger.repeats === true ||
        trigger.weekday !== undefined ||
        trigger.hour !== undefined ||
        trigger.type === "calendar" ||
        trigger.type === "daily" ||
        trigger.type === "weekly")
    ) {
      return rejectUnsupported(
        "expo-notifications.scheduleNotificationAsync() repeating/calendar trigger (no notification daemon; local timers do not survive app exit)",
      );
    }
    warnUnsupported(
      "expo-notifications.scheduleNotificationAsync() local timer only (does not survive app exit; no notification daemon)",
    );
    const id = "sevyn-local-" + ++seq;
    let delay = 0;
    if (trigger && typeof trigger.seconds === "number") delay = trigger.seconds * 1000;
    else if (trigger && trigger.date)
      delay = Math.max(0, new Date(trigger.date).getTime() - Date.now());
    const timer = setTimeout(() => {
      scheduled.delete(id);
      fire(id, request && request.content);
    }, delay);
    if (timer.unref) timer.unref();
    scheduled.set(id, { timer, request });
    return Promise.resolve(id);
  },
  cancelScheduledNotificationAsync: (id) => {
    const entry = scheduled.get(id);
    if (entry) clearTimeout(entry.timer);
    scheduled.delete(id);
    return Promise.resolve();
  },
  cancelAllScheduledNotificationsAsync: () => {
    scheduled.forEach((entry) => clearTimeout(entry.timer));
    scheduled.clear();
    return Promise.resolve();
  },
  getAllScheduledNotificationsAsync: () =>
    Promise.resolve(
      Array.from(scheduled.entries()).map(([identifier, entry]) => ({
        identifier,
        content: (entry.request && entry.request.content) || {},
        trigger: (entry.request && entry.request.trigger) || null,
      })),
    ),
  getPresentedNotificationsAsync: () => Promise.resolve([]),
  dismissNotificationAsync: () => {
    warnUnsupported(
      "expo-notifications.dismissNotificationAsync() (nothing is presented; no notification tray)",
    );
    return Promise.resolve();
  },
  dismissAllNotificationsAsync: () => Promise.resolve(),
  setBadgeCountAsync: () => {
    warnUnsupported("expo-notifications.setBadgeCountAsync() (no system badge)");
    return Promise.resolve(false);
  },
  getBadgeCountAsync: () => Promise.resolve(0),
  getLastNotificationResponseAsync: () => Promise.resolve(lastResponse),
  clearLastNotificationResponseAsync: () => {
    lastResponse = null;
    return Promise.resolve();
  },
  setNotificationChannelAsync: () => {
    warnUnsupported(
      "expo-notifications.setNotificationChannelAsync() (no channels; returns null)",
    );
    return Promise.resolve(null);
  },
  getNotificationChannelAsync: () => Promise.resolve(null),
  deleteNotificationChannelAsync: () => Promise.resolve(),
  AndroidImportance: { NONE: 0, MIN: 1, LOW: 2, DEFAULT: 3, HIGH: 4, MAX: 5 },
  SchedulableTriggerInputTypes: {
    TIME_INTERVAL: "timeInterval",
    DATE: "date",
    CALENDAR: "calendar",
    DAILY: "daily",
    WEEKLY: "weekly",
  },
};
