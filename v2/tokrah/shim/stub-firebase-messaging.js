// SevynOS — @react-native-firebase/messaging honest reject (S1,
// 2026-12-18). No push service (no FCM/APNs equivalent) exists:
// token fetch/delete and topic subscribe/unsubscribe reject instead
// of resolving as if registered. Permission truthfully reports
// DENIED (0). Listeners return real unsubscribes and warn they will
// never fire; getInitialNotification null is truthful.
"use strict";
const { rejectUnsupported, warnUnsupported } = require("./unsupported.js");
function listener(name) {
  return () => {
    warnUnsupported("@react-native-firebase/messaging." + name + "() (never fires)");
    return () => {};
  };
}
const api = {
  getToken: () => rejectUnsupported("firebase-messaging.getToken()"),
  deleteToken: () => rejectUnsupported("firebase-messaging.deleteToken()"),
  onMessage: listener("onMessage"),
  onTokenRefresh: listener("onTokenRefresh"),
  onNotificationOpenedApp: listener("onNotificationOpenedApp"),
  getInitialNotification: () => Promise.resolve(null),
  // AuthorizationStatus: DENIED = 0. No prompt exists to grant it.
  requestPermission: () => Promise.resolve(0),
  hasPermission: () => Promise.resolve(0),
  subscribeToTopic: () => rejectUnsupported("firebase-messaging.subscribeToTopic()"),
  unsubscribeFromTopic: () =>
    rejectUnsupported("firebase-messaging.unsubscribeFromTopic()"),
  registerDeviceForRemoteMessages: () =>
    rejectUnsupported("firebase-messaging.registerDeviceForRemoteMessages()"),
  isDeviceRegisteredForRemoteMessages: false,
  setBackgroundMessageHandler: () => {
    warnUnsupported("firebase-messaging.setBackgroundMessageHandler() (never fires)");
  },
  AuthorizationStatus: { NOT_DETERMINED: -1, DENIED: 0, AUTHORIZED: 1, PROVISIONAL: 2 },
};
function messaging() {
  return api;
}
module.exports = Object.assign(messaging, api, { default: messaging });
Object.defineProperty(module.exports, "__esModule", { value: true });
