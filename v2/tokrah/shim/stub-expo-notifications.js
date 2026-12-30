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
// getExpoPushTokenAsync registers that device token with the Sevyn
// push relay (https://push.sevynos.org, override
// SEVYN_PUSH_RELAY_URL) and returns the relay-minted
// ExponentPushToken[sevyn-...]; if the relay is unreachable or
// answers anything else it rejects loud — a token is never faked.
// After a successful registration this module polls the relay
// (POST /poll, drain semantics) and hands each remote notification
// to `sevyn notify push --token`, so the banner/Center and the
// per-app `remote` event queue (received listeners) are the exact
// on-device path; the overlay's `sevyn notify relay-poll` tick does
// the same with the app closed. No notification
// channels (Android concept): channel
// creation resolves null (warned). Categories register/get/delete
// for real (persisted per-app) but the daemon banner does not render
// category action buttons yet — registering one warns loud, and a
// scheduled categoryIdentifier is preserved in the delivered
// content. Content fields the daemon cannot present (subtitle,
// sound, threadId, attachments, ...) warn loud at schedule time and
// are preserved in the delivered notification content via a reserved
// data wrapper, never silently dropped. Unsupported triggers
// (location, timezone calendar, partial calendar dates, unknown
// types) reject loud. Off device (no host) the S1 behavior
// stands: permissions denied, local timers only, repeating triggers
// reject — nothing pretends a daemon answered.
"use strict";
const { rejectUnsupported, warnUnsupported } = require("./unsupported.js");
const svc = require("./sevyn-services.js");
let React = null;
try {
  React = require("react");
} catch {
  React = null; // Node harness: hooks need the bundle's React.
}

let seq = 0;
const localScheduled = new Map();
const received = new Set();
const responses = new Set();
const dismissed = new Set();
const pushTokenListeners = new Set();
let lastPushTokenKey = null;
const categories = new Map();
let categoriesLoaded = false;
let handler = null;
let lastResponse = null;
let pollTimer = null;
let polling = false;
// Push-relay state, set only by a successful relay registration.
let relayState = null;
let relayTimer = null;
let relayPolling = false;
const relaySeen = new Set();
const DEFAULT_PUSH_RELAY_URL = "https://push.sevynos.org";

// Content fields the daemon banner cannot present. They warn loud at
// schedule time and ride through the daemon inside a reserved data
// wrapper so the delivered notification content still carries them.
const PRESERVED_CONTENT_FIELDS = [
  "subtitle",
  "categoryIdentifier",
  "threadIdentifier",
  "sound",
  "badge",
  "attachments",
  "launchImageName",
  "interruptionLevel",
  "relevanceScore",
  "targetContentIdentifier",
  "summaryArgument",
  "priority",
  "sticky",
  "autoDismiss",
  "color",
  "vibrate",
];
function preservedContent(content) {
  const preserved = {};
  for (const field of PRESERVED_CONTENT_FIELDS)
    if (content && content[field] !== undefined) preserved[field] = content[field];
  return preserved;
}
function encodeContentData(content) {
  const preserved = preservedContent(content);
  if (!Object.keys(preserved).length) return svc.encodeDataB64(content && content.data);
  return svc.encodeDataB64({
    __sevynNotificationContent: preserved,
    data: (content && content.data) || {},
  });
}
function decodeContentData(dataB64) {
  const decoded = svc.decodeDataB64(dataB64);
  if (
    decoded &&
    typeof decoded === "object" &&
    decoded.__sevynNotificationContent &&
    typeof decoded.__sevynNotificationContent === "object"
  )
    return {
      data: decoded.data || {},
      preserved: decoded.__sevynNotificationContent,
    };
  return { data: decoded, preserved: {} };
}
function contentFromParts(title, body, dataB64, extra) {
  const { data, preserved } = decodeContentData(dataB64);
  const merged = { ...preserved, ...(extra || {}) };
  return {
    title: title || "",
    subtitle: merged.subtitle != null ? merged.subtitle : null,
    body: body || "",
    data,
    categoryIdentifier:
      merged.categoryIdentifier != null ? merged.categoryIdentifier : null,
    threadIdentifier: merged.threadIdentifier != null ? merged.threadIdentifier : null,
    sound: merged.sound !== undefined ? merged.sound : false,
    badge: merged.badge !== undefined ? merged.badge : null,
    attachments: Array.isArray(merged.attachments) ? merged.attachments : [],
    launchImageName: merged.launchImageName != null ? merged.launchImageName : null,
    ...Object.fromEntries(
      Object.entries(merged).filter(
        ([field]) =>
          ![
            "subtitle",
            "categoryIdentifier",
            "threadIdentifier",
            "sound",
            "badge",
            "attachments",
            "launchImageName",
          ].includes(field),
      ),
    ),
  };
}
function warnDroppedContentFields(content) {
  loadCategories();
  for (const field of Object.keys(preservedContent(content))) {
    if (field === "categoryIdentifier") {
      warnUnsupported(
        categories.has(String(content.categoryIdentifier))
          ? "expo-notifications category actions (registered category '" +
              String(content.categoryIdentifier) +
              "' is preserved in delivered content, but the SevynOS banner does not render action buttons yet)"
          : "expo-notifications categoryIdentifier '" +
              String(content.categoryIdentifier) +
              "' (no such category is registered; preserved in delivered content only)",
      );
    } else {
      warnUnsupported(
        "expo-notifications content." +
          field +
          " (the SevynOS banner does not present it; preserved in delivered content only)",
      );
    }
  }
  for (const field of Object.keys(content || {})) {
    if (!["title", "body", "data", ...PRESERVED_CONTENT_FIELDS].includes(field))
      warnUnsupported(
        "expo-notifications content." +
          field +
          " (unknown field; not presented or preserved)",
      );
  }
}
function loadCategories() {
  if (categoriesLoaded) return;
  categoriesLoaded = true;
  try {
    const h = svc.host();
    if (h && typeof h.appFileRead === "function") {
      const raw = h.appFileRead("expo-notification-categories.json");
      if (raw)
        for (const category of JSON.parse(raw))
          if (category && category.identifier)
            categories.set(String(category.identifier), category);
    }
  } catch {}
}
function saveCategories() {
  const h = svc.host();
  if (h && typeof h.appFileWrite === "function") {
    h.appFileWrite(
      "expo-notification-categories.json",
      JSON.stringify(Array.from(categories.values())),
    );
  } else {
    warnUnsupported(
      "expo-notifications category persistence (no host app-file verb; categories live in memory for this process)",
    );
  }
}
function notifyPushToken(token) {
  const key = token.type + ":" + token.data;
  if (key === lastPushTokenKey) return;
  lastPushTokenKey = key;
  pushTokenListeners.forEach((fn) => {
    try {
      fn(token);
    } catch {}
  });
}
function notificationFromEvent(ev) {
  return {
    request: {
      identifier: ev.identifier || ev.id,
      content: contentFromParts(ev.title, ev.body, ev.dataB64, ev.content),
      trigger: ev.trigger || null,
    },
    date: ev.ts || Date.now(),
  };
}

function deliver(ev) {
  const notification = notificationFromEvent(ev);
  if (ev.kind === "presented" || ev.kind === "remote") {
    if (handler && handler.handleNotification) {
      try {
        Promise.resolve(handler.handleNotification(notification))
          .then((behavior) => {
            if (!behavior || typeof behavior !== "object") return;
            if (
              behavior.shouldShowBanner === false ||
              behavior.shouldShowList === false ||
              behavior.shouldShowAlert === false
            )
              warnUnsupported(
                "expo-notifications handler shouldShowBanner/List=false (the daemon presents before this event is polled; suppression is not honored)",
              );
            if (behavior.shouldPlaySound)
              warnUnsupported(
                "expo-notifications handler shouldPlaySound (no notification sound is played on SevynOS)",
              );
            if (behavior.shouldSetBadge && notification.request.content.badge != null)
              module.exports
                .setBadgeCountAsync(notification.request.content.badge)
                .catch(() => {});
          })
          .catch(() => {});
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
      actionIdentifier:
        ev.actionIdentifier ||
        ev.actionId ||
        "expo.modules.notifications.actions.DEFAULT",
      ...(ev.userText !== undefined ? { userText: ev.userText } : {}),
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

// --- Sevyn push relay -------------------------------------------------
// Relay contract (push.sevynos.org):
//   POST /register {appId, deviceToken, platform:"sevyn"}
//     -> 200 {ok:true, expoPushToken:"ExponentPushToken[sevyn-...]"}
//   POST /poll {appId, deviceToken}
//     -> 200 {ok:true, notifications:[{id,title,body,dataB64,data,ts}]}
//        Drain semantics: returned notifications are the device's to
//        deliver; the relay does not return them again. Senders use
//        the Expo push API shape against the relay with the
//        ExponentPushToken[sevyn-...] as `to`.
function pushRelayUrl() {
  let url = "";
  try {
    if (typeof process !== "undefined" && process.env && process.env.SEVYN_PUSH_RELAY_URL)
      url = String(process.env.SEVYN_PUSH_RELAY_URL);
  } catch {}
  if (!url) {
    const h = svc.host();
    if (h && typeof h.pushRelayUrl === "string" && h.pushRelayUrl) url = h.pushRelayUrl;
  }
  return (url || DEFAULT_PUSH_RELAY_URL).replace(/\/+$/, "");
}

function relayError(what) {
  const error = new Error(
    "[SevynOS push relay] expo-notifications.getExpoPushTokenAsync() " +
      what +
      "; no Expo push token was issued (never faked).",
  );
  error.code = "ERR_SEVYNOS_PUSH_RELAY";
  return error;
}

function relayPost(path, payload) {
  if (typeof fetch !== "function")
    return Promise.reject(relayError("has no fetch transport in this runtime"));
  const url = pushRelayUrl() + path;
  let attempt;
  try {
    attempt = fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    return Promise.reject(
      relayError("relay unreachable at " + url + " (" + (e && e.message) + ")"),
    );
  }
  return Promise.resolve(attempt).then(
    (res) =>
      Promise.resolve(res && typeof res.text === "function" ? res.text() : "").then(
        (text) => {
          let parsed = null;
          try {
            parsed = JSON.parse(text);
          } catch {}
          const status = res && typeof res.status === "number" ? res.status : 0;
          if (!res || res.ok === false || status < 200 || status >= 300) {
            const reason =
              parsed && typeof parsed.error === "string" && parsed.error
                ? parsed.error
                : "HTTP " + status;
            throw relayError("relay at " + url + " refused: " + reason);
          }
          if (!parsed || typeof parsed !== "object")
            throw relayError("relay at " + url + " answered non-JSON");
          return parsed;
        },
      ),
    (e) => {
      throw relayError(
        "relay unreachable at " + url + " (" + ((e && e.message) || e) + ")",
      );
    },
  );
}

function deliverRelayNotification(note) {
  if (!note || typeof note !== "object" || !relayState) return Promise.resolve(false);
  const id = note.id != null ? String(note.id) : "";
  if (id && relaySeen.has(id)) return Promise.resolve(false);
  const title = String(note.title || note.body || "");
  if (!title) return Promise.resolve(false);
  const body = String(note.body || title);
  const dataB64 =
    typeof note.dataB64 === "string" && note.dataB64
      ? note.dataB64
      : svc.encodeDataB64(note.data);
  const cmd =
    "sevyn notify push --token " +
    svc.quote(relayState.deviceToken) +
    " --title " +
    svc.quote(title) +
    " --body " +
    svc.quote(body) +
    (dataB64 ? " --data-b64 " + svc.quote(dataB64) : "");
  return svc.execJson(cmd).then(() => {
    if (id) {
      relaySeen.add(id);
      if (relaySeen.size > 200) relaySeen.delete(relaySeen.values().next().value);
    }
    // Banner posted + `remote` event queued by the CLI; drain the
    // queue now so received listeners fire without waiting a cycle.
    ensurePolling();
    return true;
  });
}

function pollRelayOnce() {
  if (!relayState || relayPolling) return Promise.resolve(0);
  relayPolling = true;
  return relayPost("/poll", {
    appId: svc.appId(),
    deviceToken: relayState.deviceToken,
  })
    .then((reply) => {
      const notes = Array.isArray(reply.notifications) ? reply.notifications : [];
      let chain = Promise.resolve(0);
      notes.forEach((note) => {
        chain = chain.then((count) =>
          deliverRelayNotification(note)
            .then((delivered) => count + (delivered ? 1 : 0))
            .catch(() => count),
        );
      });
      return chain;
    })
    .catch(() => 0)
    .then((count) => {
      relayPolling = false;
      return count;
    });
}

function ensureRelayPolling() {
  if (!relayState) return;
  pollRelayOnce();
  if (relayTimer === null) relayTimer = setInterval(pollRelayOnce, 15000);
  if (relayTimer && typeof relayTimer.unref === "function") relayTimer.unref();
}

function getExpoPushToken(options) {
  if (!svc.hostPresent())
    return rejectUnsupported(
      "expo-notifications.getExpoPushTokenAsync() (no SevynOS host; the push relay registers an on-device token)",
    );
  const opts = options || {};
  if (opts.projectId !== undefined || opts.applicationId !== undefined)
    warnUnsupported(
      "expo-notifications.getExpoPushTokenAsync projectId/applicationId (the Sevyn push relay mints the token; Expo project ids are ignored)",
    );
  const providedToken =
    opts.devicePushToken &&
    (typeof opts.devicePushToken === "string"
      ? opts.devicePushToken
      : opts.devicePushToken.data);
  const register = providedToken
    ? Promise.resolve({ token: providedToken })
    : svc.execJson("sevyn notify register --app " + svc.quote(svc.appId()));
  return register.then((reply) => {
    const deviceToken = reply && reply.token;
    if (!deviceToken) throw relayError("on-device registry gave no device token");
    return relayPost("/register", {
      appId: svc.appId(),
      deviceToken,
      platform: "sevyn",
    }).then((registered) => {
      const token = registered.expoPushToken || registered.token;
      if (
        typeof token !== "string" ||
        !/^ExponentPushToken\[sevyn-[A-Za-z0-9._-]+\]$/.test(token)
      )
        throw relayError("relay answered without an ExponentPushToken[sevyn-...] token");
      relayState = { deviceToken, expoPushToken: token, relayUrl: pushRelayUrl() };
      ensureRelayPolling();
      const result = { type: "expo", data: token };
      notifyPushToken(result);
      return result;
    });
  });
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

function requestPermissions(options) {
  if (options && Object.keys(options).length)
    warnUnsupported(
      "expo-notifications.requestPermissionsAsync options (permission is the manifest notifications declaration; per-feature options are ignored)",
    );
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

// Validate an expo trigger. Returns an error string for anything
// this runtime cannot schedule exactly as asked — unsupported
// triggers reject loud, they are never approximated silently
// (a calendar trigger with month/day used to become a daily one).
function validateTrigger(trigger) {
  if (trigger == null) return null;
  if (trigger instanceof Date)
    return Number.isFinite(trigger.getTime()) ? null : "invalid date trigger";
  if (typeof trigger !== "object")
    return "unsupported notification trigger: " + String(trigger);
  if (trigger.channelId !== undefined)
    warnUnsupported(
      "expo-notifications trigger.channelId (no notification channels on SevynOS; ignored)",
    );
  const type = trigger.type;
  const fields = Object.keys(trigger).filter(
    (field) => !["type", "channelId"].includes(field),
  );
  const only = (allowed) => fields.every((field) => allowed.includes(field));
  const hourMinute = () =>
    Number.isInteger(trigger.hour) &&
    trigger.hour >= 0 &&
    trigger.hour <= 23 &&
    Number.isInteger(trigger.minute) &&
    trigger.minute >= 0 &&
    trigger.minute <= 59;
  if (type === "location")
    return "unsupported notification trigger: location (no geofencing on SevynOS)";
  if (type === "date" || (type === undefined && trigger.date !== undefined)) {
    if (!only(["date"])) return "unsupported date trigger fields: " + fields.join(", ");
    return Number.isFinite(new Date(trigger.date).getTime())
      ? null
      : "invalid date trigger";
  }
  if (type === "timeInterval" || (type === undefined && trigger.seconds !== undefined)) {
    if (!only(["seconds", "repeats"]))
      return "unsupported timeInterval trigger fields: " + fields.join(", ");
    if (!Number.isFinite(Number(trigger.seconds)) || Number(trigger.seconds) <= 0)
      return "timeInterval trigger needs seconds > 0";
    if (trigger.repeats && Number(trigger.seconds) < 60)
      return "repeating time-interval triggers under 60 seconds are not supported";
    return null;
  }
  if (type === "daily") {
    if (!only(["hour", "minute"]))
      return "unsupported daily trigger fields: " + fields.join(", ");
    return hourMinute() ? null : "daily trigger needs hour 0-23 and minute 0-59";
  }
  if (type === "weekly") {
    if (!only(["weekday", "hour", "minute"]))
      return "unsupported weekly trigger fields: " + fields.join(", ");
    return Number.isInteger(trigger.weekday) &&
      trigger.weekday >= 1 &&
      trigger.weekday <= 7 &&
      hourMinute()
      ? null
      : "weekly trigger needs weekday 1-7, hour 0-23 and minute 0-59";
  }
  if (
    type === "calendar" ||
    (type === undefined && (trigger.weekday !== undefined || trigger.hour !== undefined))
  ) {
    if (trigger.timezone !== undefined)
      return "unsupported calendar trigger: timezone is not supported on SevynOS";
    if (!only(["weekday", "hour", "minute", "second", "day", "month", "year", "repeats"]))
      return "unsupported calendar trigger fields: " + fields.join(", ");
    const hasDate =
      trigger.year !== undefined ||
      trigger.month !== undefined ||
      trigger.day !== undefined;
    if (hasDate) {
      if (
        trigger.year === undefined ||
        trigger.month === undefined ||
        trigger.day === undefined
      )
        return "unsupported calendar trigger: partial year/month/day dates are not approximated";
      if (trigger.weekday !== undefined)
        return "unsupported calendar trigger: weekday combined with year/month/day";
      if (trigger.repeats)
        return "unsupported calendar trigger: repeating year/month/day dates";
      const when = new Date(
        trigger.year,
        trigger.month - 1,
        trigger.day,
        trigger.hour || 0,
        trigger.minute || 0,
        trigger.second || 0,
      );
      return Number.isFinite(when.getTime()) &&
        when.getMonth() === trigger.month - 1 &&
        when.getDate() === trigger.day
        ? null
        : "invalid calendar trigger date";
    }
    if (trigger.second !== undefined && trigger.second !== 0)
      return "unsupported calendar trigger: second-level daily/weekly repeats";
    if (trigger.weekday !== undefined)
      return Number.isInteger(trigger.weekday) &&
        trigger.weekday >= 1 &&
        trigger.weekday <= 7
        ? null
        : "calendar trigger weekday must be 1-7";
    return trigger.hour !== undefined || trigger.minute !== undefined
      ? null
      : "unsupported calendar trigger: no weekday or time";
  }
  if (type === undefined && fields.length === 0) return null; // {channelId} immediate
  return "unsupported notification trigger: " + String(type);
}

// Convert a validated expo trigger to CLI flags.
function triggerFlags(trigger) {
  const error = validateTrigger(trigger);
  if (error) return { error };
  if (!trigger) return { flags: "" };
  if (trigger instanceof Date) return { flags: " --at " + trigger.getTime() };
  const type = trigger.type;
  if (type === "date" || trigger.date !== undefined)
    return { flags: " --at " + new Date(trigger.date).getTime() };
  if (type === "timeInterval" || trigger.seconds !== undefined) {
    const seconds = Number(trigger.seconds);
    return trigger.repeats
      ? { flags: " --in " + seconds + " --repeat interval:" + Math.round(seconds) }
      : { flags: " --in " + seconds };
  }
  if (type === "daily")
    return {
      flags: " --at " + nextDaily(trigger.hour, trigger.minute) + " --repeat daily",
    };
  if (type === "weekly")
    return {
      flags:
        " --at " +
        nextWeekly(trigger.weekday, trigger.hour, trigger.minute) +
        " --repeat weekly",
    };
  if (
    type === "calendar" ||
    trigger.weekday !== undefined ||
    trigger.hour !== undefined
  ) {
    if (trigger.year !== undefined) {
      const when = new Date(
        trigger.year,
        trigger.month - 1,
        trigger.day,
        trigger.hour || 0,
        trigger.minute || 0,
        trigger.second || 0,
      );
      return { flags: " --at " + when.getTime() };
    }
    if (trigger.weekday !== undefined) {
      const next = nextWeekly(trigger.weekday, trigger.hour || 0, trigger.minute || 0);
      return trigger.repeats
        ? { flags: " --at " + next + " --repeat weekly" }
        : { flags: " --at " + next };
    }
    const next = nextDaily(trigger.hour || 0, trigger.minute || 0);
    return trigger.repeats
      ? { flags: " --at " + next + " --repeat daily" }
      : { flags: " --at " + next };
  }
  return { flags: "" }; // {channelId} immediate, already warned
}

function nextDaily(hour, minute) {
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

function scheduleInner(request) {
  const content = (request && request.content) || {};
  const trigger = request && request.trigger;
  const triggerError = validateTrigger(trigger);
  if (triggerError) {
    const error = new Error(triggerError);
    error.code = "ERR_SEVYNOS_UNSUPPORTED";
    return Promise.reject(error);
  }
  warnDroppedContentFields(content);
  if (!svc.hostPresent()) {
    // S1 off-device behavior: local timers only, repeats reject.
    const oneShotCalendar =
      trigger && trigger.type === "calendar" && trigger.year !== undefined;
    if (
      trigger &&
      !oneShotCalendar &&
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
    else if (trigger instanceof Date) delay = Math.max(0, trigger.getTime() - Date.now());
    else if (trigger && trigger.date)
      delay = Math.max(0, new Date(trigger.date).getTime() - Date.now());
    else if (oneShotCalendar)
      delay = Math.max(
        0,
        new Date(
          trigger.year,
          trigger.month - 1,
          trigger.day,
          trigger.hour || 0,
          trigger.minute || 0,
          trigger.second || 0,
        ).getTime() - Date.now(),
      );
    const timer = setTimeout(() => {
      localScheduled.delete(id);
      deliver({
        kind: "presented",
        id,
        identifier: id,
        title: content.title || "",
        body: content.body || "",
        dataB64: encodeContentData(content),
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
  const dataB64 = encodeContentData(content);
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
  return svc.execJson(cmd).then((reply) => {
    if (!reply || !reply.id)
      throw new Error("sevyn notify schedule gave no notification id");
    return reply.id;
  });
}
function schedule(request) {
  return scheduleInner(request).then(
    (id) => {
      if (handler && handler.handleSuccess) {
        try {
          handler.handleSuccess(id);
        } catch {}
      }
      return id;
    },
    (error) => {
      if (handler && handler.handleError) {
        try {
          handler.handleError(error);
        } catch {}
      }
      throw error;
    },
  );
}

module.exports = {
  getPermissionsAsync: getPermissions,
  requestPermissionsAsync: requestPermissions,
  getExpoPushTokenAsync: getExpoPushToken,
  getDevicePushTokenAsync: () => {
    if (!svc.hostPresent())
      return rejectUnsupported(
        "expo-notifications.getDevicePushTokenAsync() (no SevynOS host)",
      );
    return svc
      .execJson("sevyn notify register --app " + svc.quote(svc.appId()))
      .then((reply) => {
        if (!reply || !reply.token)
          throw new Error("sevyn notify register gave no device token");
        const token = { type: "sevyn", data: reply.token };
        notifyPushToken(token);
        return token;
      });
  },
  setNotificationHandler: (h) => {
    handler = h;
  },
  addNotificationReceivedListener: (fn) => {
    if (typeof fn !== "function")
      throw new Error(
        "expo-notifications.addNotificationReceivedListener needs a function",
      );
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
    if (typeof fn !== "function")
      throw new Error(
        "expo-notifications.addNotificationResponseReceivedListener needs a function",
      );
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
    if (typeof fn !== "function")
      throw new Error(
        "expo-notifications.addNotificationDismissedListener needs a function",
      );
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
    if (!svc.hostPresent()) {
      warnUnsupported(
        "expo-notifications.cancelScheduledNotificationAsync() (no such local notification and no host in this runtime)",
      );
      return Promise.resolve();
    }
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
          content: contentFromParts(entry.title, entry.body, entry.dataB64),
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
    if (!svc.hostPresent()) {
      warnUnsupported(
        "expo-notifications.dismissAllNotificationsAsync() (nothing is presented; no host in this runtime)",
      );
      return Promise.resolve();
    }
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
    if (!svc.hostPresent()) {
      warnUnsupported(
        "expo-notifications.getBadgeCountAsync() (no system badge in this runtime; returns 0)",
      );
      return Promise.resolve(0);
    }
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
        const response = {
          notification: notificationFromEvent(reply.response),
          actionIdentifier:
            reply.response.actionIdentifier ||
            reply.response.actionId ||
            "expo.modules.notifications.actions.DEFAULT",
          ...(reply.response.userText !== undefined
            ? { userText: reply.response.userText }
            : {}),
        };
        lastResponse = response;
        return response;
      });
  },
  clearLastNotificationResponseAsync: () => {
    lastResponse = null;
    if (!svc.hostPresent()) return Promise.resolve();
    return svc
      .execJson("sevyn notify clear-last-response --app " + svc.quote(svc.appId()))
      .then(() => undefined);
  },
  setNotificationChannelAsync: () => {
    warnUnsupported(
      "expo-notifications.setNotificationChannelAsync() (no channels on SevynOS; returns null)",
    );
    return Promise.resolve(null);
  },
  getNotificationChannelAsync: () => {
    warnUnsupported(
      "expo-notifications.getNotificationChannelAsync() (no channels on SevynOS; returns null)",
    );
    return Promise.resolve(null);
  },
  deleteNotificationChannelAsync: () => {
    warnUnsupported(
      "expo-notifications.deleteNotificationChannelAsync() (no channels on SevynOS; nothing was deleted)",
    );
    return Promise.resolve();
  },
  setNotificationCategoryAsync: async (identifier, actions, options) => {
    loadCategories();
    if (!identifier || typeof identifier !== "string")
      throw new Error("setNotificationCategoryAsync needs a category identifier");
    if (!Array.isArray(actions))
      throw new Error("setNotificationCategoryAsync needs an actions array");
    for (const action of actions) {
      if (!action || !action.identifier || (!action.buttonTitle && !action.title))
        throw new Error("notification category actions need identifier and buttonTitle");
    }
    const category = {
      identifier,
      actions: actions.map((action) => ({ ...action })),
      options: options || {},
    };
    categories.set(identifier, category);
    saveCategories();
    warnUnsupported(
      "expo-notifications category actions (category '" +
        identifier +
        "' is registered and persisted, but the SevynOS banner does not render action buttons yet)",
    );
    return category;
  },
  getNotificationCategoriesAsync: async () => {
    loadCategories();
    return Array.from(categories.values()).map((category) => ({
      ...category,
      actions: category.actions.map((action) => ({ ...action })),
    }));
  },
  deleteNotificationCategoryAsync: async (identifier) => {
    loadCategories();
    const deleted = categories.delete(String(identifier));
    if (deleted) saveCategories();
    return deleted;
  },
  addPushTokenListener: (fn) => {
    if (typeof fn !== "function")
      throw new Error("expo-notifications.addPushTokenListener needs a function");
    pushTokenListeners.add(fn);
    return {
      remove() {
        pushTokenListeners.delete(fn);
      },
    };
  },
  removeNotificationSubscription: (subscription) => {
    if (subscription && typeof subscription.remove === "function") subscription.remove();
  },
  useLastNotificationResponse: () => {
    if (!React)
      throw new Error(
        "expo-notifications.useLastNotificationResponse needs React (unavailable in this runtime)",
      );
    const [response, setResponse] = React.useState(lastResponse);
    React.useEffect(() => {
      let live = true;
      const subscription = module.exports.addNotificationResponseReceivedListener(
        (next) => {
          if (live) setResponse(next);
        },
      );
      module.exports
        .getLastNotificationResponseAsync()
        .then((initial) => {
          if (live && initial) setResponse(initial);
        })
        .catch(() => {});
      return () => {
        live = false;
        subscription.remove();
      };
    }, []);
    return response;
  },
  DEFAULT_ACTION_IDENTIFIER: "expo.modules.notifications.actions.DEFAULT",
  DISMISS_ACTION_IDENTIFIER: "expo.modules.notifications.actions.DISMISS",
  // SevynOS extensions: relay truth + one poll cycle (tests/overlay).
  __sevynPushRelay: () =>
    relayState
      ? { relayUrl: relayState.relayUrl, expoPushToken: relayState.expoPushToken }
      : { relayUrl: pushRelayUrl(), expoPushToken: null },
  __sevynPollRelayOnce: pollRelayOnce,
  AndroidImportance: { NONE: 0, MIN: 1, LOW: 2, DEFAULT: 3, HIGH: 4, MAX: 5 },
  SchedulableTriggerInputTypes: {
    TIME_INTERVAL: "timeInterval",
    DATE: "date",
    CALENDAR: "calendar",
    DAILY: "daily",
    WEEKLY: "weekly",
    LOCATION: "location",
  },
};
