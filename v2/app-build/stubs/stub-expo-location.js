// SevynOS — expo-location over the real location service
// (sevyn-locationd, 2027-01-01; S4 CLI verbs in front of it).
//
// Providers in the daemon: NMEA GPS serial when a receiver is
// present (real accuracy/speed/heading/altitude), a user-set manual
// fix, else IP geolocation at honest 25 km city accuracy — source
// always named, never a fabricated precise coordinate, never
// null-island (0,0). Permission is the manifest "location"
// declaration, revocable in Settings Privacy, and the daemon
// enforces the Settings > Privacy > Location Services master
// switch. watchPositionAsync polls the daemon (it caches/pushes
// host-side). Geofencing registers regions with the daemon, which
// evaluates enter/exit on every fix and queues events this shim
// drains into the named task. startLocationUpdatesAsync delivers
// fixes to the named task while the app process lives (the daemon
// keeps the fix fresh; there is no OS background scheduler yet, so
// delivery stops when the app exits — same limit as task-manager).
// Heading is GPS course; with no receiver it rejects honestly.
// Geocode/reverse go through Nominatim (OSM) host-side. Off device
// (no host) everything keeps the honest-reject behavior.
"use strict";
const { rejectUnsupported } = require("./unsupported.js");
const svc = require("./sevyn-services.js");

function permissionShape(reply) {
  const granted = !!(reply && reply.granted);
  return {
    status: granted ? "granted" : "denied",
    granted,
    canAskAgain: false,
  };
}

function foregroundPermission(verb) {
  if (!svc.hostPresent())
    return Promise.resolve({
      status: "denied",
      granted: false,
      canAskAgain: false,
    });
  return svc
    .execJson("sevyn location " + verb + " --app " + svc.quote(svc.appId()))
    .then(permissionShape);
}

function positionFromFix(fix) {
  return {
    coords: {
      latitude: fix.latitude,
      longitude: fix.longitude,
      altitude: fix.altitude != null ? fix.altitude : null,
      accuracy: fix.accuracy,
      altitudeAccuracy: null,
      heading: fix.heading != null ? fix.heading : null,
      speed: fix.speed != null ? fix.speed : null,
    },
    timestamp: fix.ts || Date.now(),
    // SevynOS extension: where the fix came from and the coarse
    // place names, so callers can label it honestly.
    source: fix.source || "ip",
    city: fix.city || "",
    region: fix.region || "",
    country: fix.country || "",
  };
}

function getCurrentPosition() {
  if (!svc.hostPresent())
    return rejectUnsupported("expo-location.getCurrentPositionAsync()");
  return svc
    .execJson("sevyn location get --app " + svc.quote(svc.appId()))
    .then(positionFromFix);
}

function backgroundPermission() {
  if (!svc.hostPresent())
    return Promise.resolve({ status: "denied", granted: false, canAskAgain: false });
  return Promise.all([
    foregroundPermission("permission"),
    svc.execJson("sevyn location status").catch(() => null),
  ]).then(([fg, status]) => {
    const granted = !!(fg.granted && status && status.enabled);
    return { status: granted ? "granted" : "denied", granted, canAskAgain: false };
  });
}

function getHeading() {
  if (!svc.hostPresent())
    return rejectUnsupported("expo-location.getHeadingAsync()");
  return getCurrentPosition().then((position) => {
    if (position.coords.heading == null)
      throw new Error(
        "heading unavailable: no GPS course (SevynOS has no compass; " +
          "heading comes from a GPS receiver while moving)",
      );
    return {
      trueHeading: position.coords.heading,
      magHeading: position.coords.heading,
      accuracy: 2,
    };
  });
}

const locationTasks = new Map();
const geofenceTasks = new Map();

function taskFn(name) {
  const reg = globalThis.__sevynTasks;
  return reg && reg.defs ? reg.defs.get(String(name)) : null;
}

function startLocationUpdates(taskName, options) {
  if (!svc.hostPresent())
    return rejectUnsupported("expo-location.startLocationUpdatesAsync()");
  const name = String(taskName || "");
  if (!name)
    return Promise.reject(
      new Error("startLocationUpdatesAsync needs a task name"),
    );
  stopLocationUpdates(name);
  const intervalMs = Math.max(5000, (options && options.timeInterval) || 30000);
  const tick = () => {
    getCurrentPosition()
      .then((position) => {
        const fn = taskFn(name);
        if (fn) return fn({ data: { locations: [position] }, error: null });
      })
      .catch(() => {});
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  if (timer && typeof timer.unref === "function") timer.unref();
  locationTasks.set(name, timer);
  return Promise.resolve();
}

function stopLocationUpdates(taskName) {
  const name = String(taskName || "");
  if (locationTasks.has(name)) {
    clearInterval(locationTasks.get(name));
    locationTasks.delete(name);
  }
  return Promise.resolve();
}

function startGeofencing(taskName, regions) {
  if (!svc.hostPresent())
    return rejectUnsupported("expo-location.startGeofencingAsync()");
  const name = String(taskName || "");
  if (!name || !Array.isArray(regions) || regions.length === 0)
    return Promise.reject(
      new Error("startGeofencingAsync needs a task name and regions"),
    );
  const app = svc.quote(svc.appId());
  const adds = regions.map((r) =>
    svc.execJson(
      "sevyn location geofence add --app " + app +
        " --id " + svc.quote(String(r.identifier || "")) +
        " --lat " + Number(r.latitude) +
        " --lon " + Number(r.longitude) +
        " --radius " + Number(r.radius || 100),
    ),
  );
  return Promise.all(adds).then(() => {
    stopGeofencing(name);
    const tick = () => {
      svc
        .execJson("sevyn location geofence events --app " + app)
        .then((reply) => {
          const fn = taskFn(name);
          if (!fn) return;
          for (const ev of reply.events || []) {
            const region =
              regions.find((r) => String(r.identifier) === ev.id) ||
              { identifier: ev.id };
            fn({
              data: {
                eventType: ev.event === "enter" ? 1 : 2,
                region,
              },
              error: null,
            });
          }
        })
        .catch(() => {});
    };
    const timer = setInterval(tick, 15000);
    if (timer && typeof timer.unref === "function") timer.unref();
    geofenceTasks.set(name, { timer, regions });
  });
}

function stopGeofencing(taskName) {
  const name = String(taskName || "");
  const entry = geofenceTasks.get(name);
  if (entry) {
    clearInterval(entry.timer);
    geofenceTasks.delete(name);
    if (svc.hostPresent()) {
      const app = svc.quote(svc.appId());
      for (const r of entry.regions)
        svc.execJson(
          "sevyn location geofence remove --app " + app +
            " --id " + svc.quote(String(r.identifier || "")),
        ).catch(() => {});
    }
  }
  return Promise.resolve();
}

module.exports = {
  getCurrentPositionAsync: getCurrentPosition,
  getLastKnownPositionAsync: () => {
    if (!svc.hostPresent()) return Promise.resolve(null);
    return svc
      .execJson("sevyn location last --app " + svc.quote(svc.appId()))
      .then((reply) => (reply.fix ? positionFromFix(reply.fix) : null))
      .catch(() => null);
  },
  getForegroundPermissionsAsync: () => foregroundPermission("permission"),
  requestForegroundPermissionsAsync: () => foregroundPermission("request"),
  // Background = the daemon keeps fixes/geofences fresh; delivery
  // to a task runs while the app process lives. Granted mirrors
  // the foreground grant + master switch.
  getBackgroundPermissionsAsync: () => backgroundPermission(),
  requestBackgroundPermissionsAsync: () => backgroundPermission(),
  watchPositionAsync: (options, callback) => {
    if (!svc.hostPresent())
      return rejectUnsupported("expo-location.watchPositionAsync()");
    if (typeof callback !== "function")
      return Promise.reject(new Error("watchPositionAsync needs a callback"));
    const intervalMs = Math.max(5000, (options && options.timeInterval) || 30000);
    let stopped = false;
    let lastKey = "";
    const tick = () => {
      if (stopped) return;
      getCurrentPosition()
        .then((position) => {
          if (stopped) return;
          const key = position.coords.latitude + "," + position.coords.longitude;
          const distance = (options && options.distanceInterval) || 0;
          if (key !== lastKey || distance === 0) {
            lastKey = key;
            try {
              callback(position);
            } catch {}
          }
        })
        .catch(() => {
          /* a failed poll is not a fix; the watch stays armed */
        });
    };
    tick();
    const timer = setInterval(tick, intervalMs);
    if (timer && typeof timer.unref === "function") timer.unref();
    return Promise.resolve({
      remove() {
        stopped = true;
        clearInterval(timer);
      },
    });
  },
  watchHeadingAsync: (callback) => {
    if (typeof callback !== "function")
      return Promise.reject(new Error("watchHeadingAsync needs a callback"));
    let stopped = false;
    const tick = () => {
      if (stopped) return;
      getHeading()
        .then((h) => { if (!stopped) try { callback(h); } catch {} })
        .catch(() => {});
    };
    tick();
    const timer = setInterval(tick, 5000);
    if (timer && typeof timer.unref === "function") timer.unref();
    return Promise.resolve({
      remove() { stopped = true; clearInterval(timer); },
    });
  },
  getHeadingAsync: () => getHeading(),
  reverseGeocodeAsync: (coords) => {
    if (!svc.hostPresent())
      return rejectUnsupported("expo-location.reverseGeocodeAsync()");
    return svc
      .execJson(
        "sevyn location reverse --app " +
          svc.quote(svc.appId()) +
          " --lat " +
          Number(coords && coords.latitude) +
          " --lon " +
          Number(coords && coords.longitude),
      )
      .then((reply) => [reply.address || {}]);
  },
  geocodeAsync: (address) => {
    if (!svc.hostPresent()) return rejectUnsupported("expo-location.geocodeAsync()");
    return svc
      .execJson(
        "sevyn location geocode --app " +
          svc.quote(svc.appId()) +
          " --query " +
          svc.quote(address || ""),
      )
      .then((reply) =>
        (reply.results || []).map((r) => ({
          latitude: r.latitude,
          longitude: r.longitude,
          altitude: null,
          accuracy: null,
        })),
      );
  },
  hasServicesEnabledAsync: () => {
    if (!svc.hostPresent()) return Promise.resolve(false);
    return svc
      .execJson("sevyn location status")
      .then((reply) => !!(reply && reply.enabled))
      .catch(() => false);
  },
  startGeofencingAsync: (taskName, regions) =>
    startGeofencing(taskName, regions),
  stopGeofencingAsync: (taskName) => stopGeofencing(taskName),
  startLocationUpdatesAsync: (taskName, options) =>
    startLocationUpdates(taskName, options),
  stopLocationUpdatesAsync: (taskName) => stopLocationUpdates(taskName),
  hasStartedLocationUpdatesAsync: (taskName) =>
    Promise.resolve(locationTasks.has(String(taskName))),
  hasStartedGeofencingAsync: (taskName) =>
    Promise.resolve(geofenceTasks.has(String(taskName))),
  PermissionStatus: {
    GRANTED: "granted",
    DENIED: "denied",
    UNDETERMINED: "undetermined",
  },
  LocationAccuracy: {
    Lowest: 1,
    Low: 2,
    Balanced: 3,
    High: 4,
    Highest: 5,
    BestForNavigation: 6,
  },
  Accuracy: { Lowest: 1, Low: 2, Balanced: 3, High: 4, Highest: 5, BestForNavigation: 6 },
  GeofencingEventType: { Enter: 1, Exit: 2 },
  GeofencingRegionState: { Unknown: 0, Inside: 1, Outside: 2 },
};
