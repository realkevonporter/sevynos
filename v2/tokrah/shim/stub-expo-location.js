// SevynOS — expo-location, real with honest accuracy (S4, 2026-12-20).
//
// The fix source is IP-based geolocation behind `sevyn location get`
// (permission-gated by the manifest "location" declaration, revocable
// in Settings Privacy). Accuracy is reported truthfully as 25 km
// (city-level) with the source named — never a fabricated precise
// coordinate, and never the old null-island (0,0). No network or a
// refused lookup REJECTS. watchPositionAsync polls the service
// (cached host-side for 10 minutes, so a watch does not hammer the
// lookup). Geocode/reverse go through Nominatim (OSM) host-side and
// reject offline.
//
// Honest limits: no GPS, no compass (heading rejects), no background
// location (background permission denied, startLocationUpdates /
// geofencing reject). Off device (no host) everything keeps the S1
// honest-reject behavior.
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
      altitude: null,
      accuracy: fix.accuracy,
      altitudeAccuracy: null,
      heading: null,
      speed: null,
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
  // No background location service exists; denied is the truth.
  getBackgroundPermissionsAsync: () =>
    Promise.resolve({ status: "denied", granted: false, canAskAgain: false }),
  requestBackgroundPermissionsAsync: () =>
    Promise.resolve({ status: "denied", granted: false, canAskAgain: false }),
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
  watchHeadingAsync: () =>
    rejectUnsupported("expo-location.watchHeadingAsync() (no compass)"),
  getHeadingAsync: () =>
    rejectUnsupported("expo-location.getHeadingAsync() (no compass)"),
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
  startGeofencingAsync: () => rejectUnsupported("expo-location.startGeofencingAsync()"),
  startLocationUpdatesAsync: () =>
    rejectUnsupported(
      "expo-location.startLocationUpdatesAsync() (no background location)",
    ),
  stopLocationUpdatesAsync: () => Promise.resolve(),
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
};
