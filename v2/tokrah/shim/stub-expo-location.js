// SevynOS — expo-location honest reject (S1, 2026-12-18). There is
// no location hardware/service on SevynOS yet. The old stub returned
// a null-island (0,0) fix with accuracy 0 while reporting permission
// denied — flows that read the position silently used a fabricated
// coordinate. Position/geocode calls now reject with
// ERR_SEVYNOS_UNSUPPORTED, permission truthfully reports denied, and
// services report disabled. getLastKnownPositionAsync resolving null
// is the API's documented "no fix" answer and stays.
"use strict";
const { rejectUnsupported } = require("./unsupported.js");
const denied = () =>
  Promise.resolve({ status: "denied", granted: false, canAskAgain: false });
module.exports = {
  getCurrentPositionAsync: () =>
    rejectUnsupported("expo-location.getCurrentPositionAsync()"),
  getLastKnownPositionAsync: () => Promise.resolve(null),
  getForegroundPermissionsAsync: denied,
  requestForegroundPermissionsAsync: denied,
  getBackgroundPermissionsAsync: denied,
  requestBackgroundPermissionsAsync: denied,
  watchPositionAsync: () => rejectUnsupported("expo-location.watchPositionAsync()"),
  watchHeadingAsync: () => rejectUnsupported("expo-location.watchHeadingAsync()"),
  getHeadingAsync: () => rejectUnsupported("expo-location.getHeadingAsync()"),
  reverseGeocodeAsync: () => rejectUnsupported("expo-location.reverseGeocodeAsync()"),
  geocodeAsync: () => rejectUnsupported("expo-location.geocodeAsync()"),
  hasServicesEnabledAsync: () => Promise.resolve(false),
  startGeofencingAsync: () => rejectUnsupported("expo-location.startGeofencingAsync()"),
  startLocationUpdatesAsync: () =>
    rejectUnsupported("expo-location.startLocationUpdatesAsync()"),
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
