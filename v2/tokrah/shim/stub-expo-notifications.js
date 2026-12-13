// SevynOS — expo-notifications (W7 Wave E). No push service exists
// (no APNs/FCM equivalent), so push tokens stay empty and honest.
// Local scheduled notifications ARE real while the app runs: timers
// fire received-listeners and the handler; badge count is tracked.
// They do not survive app exit — no notification daemon verb yet.
"use strict";
let badge = 0,
  seq = 0;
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
    Promise.resolve({ status: "granted", canAskAgain: true, granted: true }),
  requestPermissionsAsync: () =>
    Promise.resolve({ status: "granted", canAskAgain: true, granted: true }),
  getExpoPushTokenAsync: () => Promise.resolve({ type: "expo", data: "" }),
  getDevicePushTokenAsync: () => Promise.resolve({ type: "sevyn", data: "" }),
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
    const id = "sevyn-local-" + ++seq;
    const trigger = request && request.trigger;
    let delay = 0;
    if (trigger && typeof trigger.seconds === "number") delay = trigger.seconds * 1000;
    else if (trigger && trigger.date)
      delay = Math.max(0, new Date(trigger.date).getTime() - Date.now());
    const timer = setTimeout(() => {
      scheduled.delete(id);
      fire(id, request && request.content);
    }, delay);
    if (timer.unref) timer.unref();
    scheduled.set(id, timer);
    return Promise.resolve(id);
  },
  cancelScheduledNotificationAsync: (id) => {
    const t = scheduled.get(id);
    if (t) clearTimeout(t);
    scheduled.delete(id);
    return Promise.resolve();
  },
  cancelAllScheduledNotificationsAsync: () => {
    scheduled.forEach(clearTimeout);
    scheduled.clear();
    return Promise.resolve();
  },
  dismissNotificationAsync: () => Promise.resolve(),
  dismissAllNotificationsAsync: () => Promise.resolve(),
  setBadgeCountAsync: (n) => {
    badge = Math.max(0, n | 0);
    return Promise.resolve(true);
  },
  getBadgeCountAsync: () => Promise.resolve(badge),
  getLastNotificationResponseAsync: () => Promise.resolve(lastResponse),
  clearLastNotificationResponseAsync: () => {
    lastResponse = null;
    return Promise.resolve();
  },
  setNotificationChannelAsync: () => Promise.resolve(),
  AndroidImportance: { NONE: 0, MIN: 1, LOW: 2, DEFAULT: 3, HIGH: 4, MAX: 5 },
};
