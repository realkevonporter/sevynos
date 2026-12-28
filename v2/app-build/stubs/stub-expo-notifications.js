// SevynOS — expo-notifications, real (S4, 2026-12-20).
//
// On device this is a thin adapter over the notification daemon
// surface (`sevyn notify ...`): the overlay owns the tray/banner/
// Center/badge, the schedule store persists in /data and fires with
// the app closed (overlay ticks `sevyn notify due`), presented /
// dismissed / response (tap) events queue per app and are delivered
// to listeners by polling while any listener exists. Permission is
// the manifest "notifications" declaration (install-time grant,
// revocable in Settings Privacy) — requestPermissionsAsync reports
// that truth; an app that never declared it, or whose grant was
// revoked, is denied and cannot re-grant itself.
//
// Push: getDevicePushTokenAsync registers with the on-device push
// registry (`sevyn notify register`, Track P) and returns the real
// per-app device token; delivery (`sevyn notify push --token`)
// queues a `remote` event delivered to received listeners here.
// Honest limit: no external Expo/APNs/FCM relay yet, so
// getExpoPushTokenAsync still rejects loud. No notification
// channels (Android concept): channel
// creation resolves null. Off device (no host) the S1 behavior
// stands: permissions denied, local timers only, repeating triggers
// reject — nothing pretends a daemon answered.
"use strict";
const { rejectUnsupported, warnUnsupported } = require("./unsupported.js");
const svc = require("./sevyn-services.js");

let seq = 0;
const localScheduled = new Map();
const received = new Set();
const responses = new Set();
const dismissed = new Set();
let handler = null;
let lastResponse = null;
let pollTimer = null;
let polling = false;

function notificationFromEvent(ev) {
  return {
    request: {
      identifier: ev.identifier || ev.id,
      content: {
        title: ev.title || "",
        body: ev.body || "",
        data: svc.decodeDataB64(ev.dataB64),
      },
      trigger: null,
    },
    date: ev.ts || Date.now(),
  };
}

function deliver(ev) {
  const notification = notificationFromEvent(ev);
  if (ev.kind === "presented" || ev.kind === "remote") {
    if (handler && handler.handleNotification) {
      try {
        handler.handleNotification(notification);
      } catch {}
    }
    received.forEach((fn) => {
      try {
        fn(notification);
      } catch {}
    });
  } else if (ev.kind === "response") {
    const response = {
      notification,
      actionIdentifier: "expo.modules.notifications.actions.DEFAULT",
    };
    lastResponse = response;
    responses.forEach((fn) => {
      try {
        fn(response);
      } catch {}
    });
  } else if (ev.kind === "dismissed") {
    dismissed.forEach((fn) => {
      try {
        fn(notification);
      } catch {}
    });
  }
}

function ensurePolling() {
  if (!svc.hostPresent()) return;
  if (received.size === 0 && responses.size === 0 && dismissed.size === 0) return;
  const tick = () => {
    if (polling) return;
    polling = true;
    svc
      .execJson("sevyn notify events --app " + svc.quote(svc.appId()))
      .then((reply) => {
        const events = reply && Array.isArray(reply.events) ? reply.events : [];
        events.forEach(deliver);
      })
      .catch(() => {})
      .then(() => {
        polling = false;
      });
  };
  tick();
  if (pollTimer === null) pollTimer = setInterval(tick, 3000);
  if (pollTimer && typeof pollTimer.unref === "function") pollTimer.unref();
}

function stopPollingIfIdle() {
  if (
    received.size === 0 &&
    responses.size === 0 &&
    dismissed.size === 0 &&
    pollTimer !== null
  ) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function permissionShape(reply) {
  const granted = !!(reply && reply.granted);
  return {
    status: granted ? "granted" : "denied",
    granted,
    canAskAgain: false,
    ios: {
      status: granted ? 2 : 1,
      allowsAlert: granted,
      allowsBadge: granted,
      allowsSound: granted,
    },
  };
}

function getPermissions() {
  if (!svc.hostPresent())
    return Promise.resolve({
      status: "undetermined",
      canAskAgain: false,
      granted: false,
    });
  return svc
    .execJson("sevyn notify permission --app " + svc.quote(svc.appId()))
    .then(permissionShape);
}

function requestPermissions() {
  if (!svc.hostPresent())
    return Promise.resolve({
      status: "denied",
      canAskAgain: false,
      granted: false,
    });
  return svc
    .execJson("sevyn notify request --app " + svc.quote(svc.appId()))
    .then(permissionShape);
}

// Convert an expo trigger to CLI flags. Returns {flags} or {error}.
function triggerFlags(trigger) {
  if (!trigger) return { flags: "" };
  const type = trigger.type;
  if (type === "date" || trigger.date !== undefined) {
    const ms = new Date(trigger.date).getTime();
    if (!Number.isFinite(ms)) return { error: "invalid date trigger" };
    return { flags: " --at " + ms };
  }
  if (type === "timeInterval" || trigger.seconds !== undefined) {
    const seconds = Number(trigger.seconds) || 0;
    if (trigger.repeats) {
      if (seconds < 60)
        return {
          error: "repeating time-interval triggers under 60 seconds are not supported",
        };
      return { flags: " --in " + seconds + " --repeat interval:" + Math.round(seconds) };
    }
    return { flags: " --in " + seconds };
  }
  if (type === "daily") {
    const next = nextDaily(trigger.hour || 0, trigger.minute || 0, 1);
    return { flags: " --at " + next + " --repeat daily" };
  }
  if (type === "weekly") {
    const next = nextWeekly(trigger.weekday, trigger.hour || 0, trigger.minute || 0);
    return { flags: " --at " + next + " --repeat weekly" };
  }
  if (
    type === "calendar" ||
    trigger.weekday !== undefined ||
    trigger.hour !== undefined
  ) {
    if (trigger.weekday !== undefined) {
      const next = nextWeekly(trigger.weekday, trigger.hour || 0, trigger.minute || 0);
      return trigger.repeats
        ? { flags: " --at " + next + " --repeat weekly" }
        : { flags: " --at " + next };
    }
    const next = nextDaily(
      trigger.hour || 0,
      trigger.minute || 0,
      trigger.repeats ? 1 : 0,
    );
    return trigger.repeats
      ? { flags: " --at " + next + " --repeat daily" }
      : { flags: " --at " + next };
  }
  return { error: "unsupported notification trigger: " + String(type) };
}

function nextDaily(hour, minute, _repeats) {
  const d = new Date();
  d.setHours(hour, minute, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

function nextWeekly(weekday, hour, minute) {
  // Expo weekday: 1 = Sunday .. 7 = Saturday.
  const target = ((Number(weekday) || 1) - 1 + 7) % 7;
  const d = new Date();
  d.setHours(hour, minute, 0, 0);
  let add = (target - d.getDay() + 7) % 7;
  if (add === 0 && d.getTime() <= Date.now()) add = 7;
  d.setDate(d.getDate() + add);
  return d.getTime();
}

function schedule(request) {
  const content = (request && request.content) || {};
  const trigger = request && request.trigger;
  if (!svc.hostPresent()) {
    // S1 off-device behavior: local timers only, repeats reject.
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
        "expo-notifications.scheduleNotificationAsync() repeating/calendar trigger (no notification daemon in this runtime; local timers do not survive app exit)",
      );
    }
    warnUnsupported(
      "expo-notifications.scheduleNotificationAsync() local timer only (does not survive app exit; no host in this runtime)",
    );
    const id = "sevyn-local-" + ++seq;
    let delay = 0;
    if (trigger && typeof trigger.seconds === "number") delay = trigger.seconds * 1000;
    else if (trigger && trigger.date)
      delay = Math.max(0, new Date(trigger.date).getTime() - Date.now());
    const timer = setTimeout(() => {
      localScheduled.delete(id);
      deliver({
        kind: "presented",
        id,
        identifier: id,
        title: content.title || "",
        body: content.body || "",
        dataB64: svc.encodeDataB64(content.data),
        ts: Date.now(),
      });
    }, delay);
    if (timer.unref) timer.unref();
    localScheduled.set(id, { timer, request });
    return Promise.resolve(id);
  }
  const t = triggerFlags(trigger);
  if (t.error) return Promise.reject(new Error(t.error));
  const identifier = request && request.identifier ? String(request.identifier) : "";
  const dataB64 = svc.encodeDataB64(content.data);
  const cmd =
    "sevyn notify schedule --app " +
    svc.quote(svc.appId()) +
    " --title " +
    svc.quote(content.title || "") +
    " --body " +
    svc.quote(content.body || "") +
    (dataB64 ? " --data-b64 " + svc.quote(dataB64) : "") +
    (identifier ? " --id " + svc.quote(identifier) : "") +
    t.flags;
  return svc.execJson(cmd).then((reply) => reply.id);
}

module.exports = {
  getPermissionsAsync: getPermissions,
  requestPermissionsAsync: requestPermissions,
  getExpoPushTokenAsync: () =>
    rejectUnsupported(
      "expo-notifications.getExpoPushTokenAsync() (no Expo push relay; use getDevicePushTokenAsync)",
    ),
  getDevicePushTokenAsync: () => {
    if (!svc.hostPresent())
      return rejectUnsupported(
        "expo-notifications.getDevicePushTokenAsync() (no SevynOS host)",
      );
    return svc
      .execJson("sevyn notify register --app " + svc.quote(svc.appId()))
      .then((reply) => ({ type: "sevyn", data: reply.token }));
  },
  setNotificationHandler: (h) => {
    handler = h;
  },
  addNotificationReceivedListener: (fn) => {
    received.add(fn);
    ensurePolling();
    return {
      remove() {
        received.delete(fn);
        stopPollingIfIdle();
      },
    };
  },
  addNotificationResponseReceivedListener: (fn) => {
    responses.add(fn);
    ensurePolling();
    return {
      remove() {
        responses.delete(fn);
        stopPollingIfIdle();
      },
    };
  },
  addNotificationDismissedListener: (fn) => {
    dismissed.add(fn);
    ensurePolling();
    return {
      remove() {
        dismissed.delete(fn);
        stopPollingIfIdle();
      },
    };
  },
  scheduleNotificationAsync: schedule,
  cancelScheduledNotificationAsync: (id) => {
    const entry = localScheduled.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      localScheduled.delete(id);
      return Promise.resolve();
    }
    if (!svc.hostPresent()) return Promise.resolve();
    return svc
      .execJson(
        "sevyn notify cancel --app " + svc.quote(svc.appId()) + " --id " + svc.quote(id),
      )
      .then(() => undefined);
  },
  cancelAllScheduledNotificationsAsync: () => {
    localScheduled.forEach((entry) => clearTimeout(entry.timer));
    localScheduled.clear();
    if (!svc.hostPresent()) return Promise.resolve();
    return svc
      .execJson("sevyn notify cancel-all --app " + svc.quote(svc.appId()))
      .then(() => undefined);
  },
  getAllScheduledNotificationsAsync: () => {
    if (!svc.hostPresent())
      return Promise.resolve(
        Array.from(localScheduled.entries()).map(([identifier, entry]) => ({
          identifier,
          content: (entry.request && entry.request.content) || {},
          trigger: (entry.request && entry.request.trigger) || null,
        })),
      );
    return svc
      .execJson("sevyn notify list --app " + svc.quote(svc.appId()))
      .then((reply) =>
        (reply.scheduled || []).map((entry) => ({
          identifier: entry.id,
          content: {
            title: entry.title || "",
            body: entry.body || "",
            data: svc.decodeDataB64(entry.dataB64),
          },
          trigger: {
            type: "date",
            date: entry.fireAt,
            repeats: entry.repeatSec > 0,
          },
        })),
      );
  },
  getPresentedNotificationsAsync: () => {
    if (!svc.hostPresent()) return Promise.resolve([]);
    return svc
      .execJson("sevyn notify presented --app " + svc.quote(svc.appId()))
      .then((reply) =>
        (reply.presented || []).map((item) =>
          notificationFromEvent({
            id: item.id,
            identifier: item.identifier,
            title: item.title,
            body: item.body,
            dataB64: item.dataB64,
            ts: item.ts,
          }),
        ),
      );
  },
  dismissNotificationAsync: (id) => {
    if (!svc.hostPresent()) {
      warnUnsupported(
        "expo-notifications.dismissNotificationAsync() (nothing is presented; no host in this runtime)",
      );
      return Promise.resolve();
    }
    return svc
      .execJson(
        "sevyn notify dismiss --app " + svc.quote(svc.appId()) + " --id " + svc.quote(id),
      )
      .then(() => undefined);
  },
  dismissAllNotificationsAsync: () => {
    if (!svc.hostPresent()) return Promise.resolve();
    return svc
      .execJson("sevyn notify dismiss-all --app " + svc.quote(svc.appId()))
      .then(() => undefined);
  },
  setBadgeCountAsync: (count) => {
    if (!svc.hostPresent()) {
      warnUnsupported(
        "expo-notifications.setBadgeCountAsync() (no system badge in this runtime)",
      );
      return Promise.resolve(false);
    }
    return svc
      .execJson(
        "sevyn notify badge --app " +
          svc.quote(svc.appId()) +
          " --set " +
          Math.max(0, Math.round(Number(count) || 0)),
      )
      .then(() => true);
  },
  getBadgeCountAsync: () => {
    if (!svc.hostPresent()) return Promise.resolve(0);
    return svc
      .execJson("sevyn notify badge --app " + svc.quote(svc.appId()))
      .then((reply) => reply.badge || 0);
  },
  getLastNotificationResponseAsync: () => {
    if (lastResponse) return Promise.resolve(lastResponse);
    if (!svc.hostPresent()) return Promise.resolve(null);
    return svc
      .execJson("sevyn notify last-response --app " + svc.quote(svc.appId()))
      .then((reply) => {
        if (!reply.response) return null;
        return {
          notification: notificationFromEvent(reply.response),
          actionIdentifier: "expo.modules.notifications.actions.DEFAULT",
        };
      })
      .catch(() => null);
  },
  clearLastNotificationResponseAsync: () => {
    lastResponse = null;
    if (!svc.hostPresent()) return Promise.resolve();
    return svc
      .execJson("sevyn notify clear-last-response --app " + svc.quote(svc.appId()))
      .then(() => undefined)
      .catch(() => undefined);
  },
  setNotificationChannelAsync: () => {
    warnUnsupported(
      "expo-notifications.setNotificationChannelAsync() (no channels on SevynOS; returns null)",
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
