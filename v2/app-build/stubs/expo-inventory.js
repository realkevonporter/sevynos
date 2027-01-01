"use strict";
// Expo behavior-parity inventory (Wave C, 2026-12-30). Every Expo
// module mapped in metro.config.js / build-user-app.mjs MUST be
// classified here, and every common unmapped module MUST be listed
// loud so builds resolve to a named honest failure instead of a
// resolver error. Gate: test-expo-inventory.js. Counts are behavior
// parity on the default path (audit RN-GAP-AUDIT-20261230.md §5):
// mapped 4 real / 30 partial / 5 loud, plus loud-unmapped below.
// Identical copies: v2/app-build/stubs/ + v2/tokrah/shim/.
const EXPO_MODULES = {
  "expo-blur": {
    status: "real",
    limits:
      "host-backed; documented surface behaves equivalently on default path (audit §5)",
  },
  "expo-linear-gradient": {
    status: "real",
    limits:
      "host-backed; documented surface behaves equivalently on default path (audit §5)",
  },
  "expo-crypto": {
    status: "real",
    limits:
      "host-backed; documented surface behaves equivalently on default path (audit §5)",
  },
  "expo-font": {
    status: "real",
    limits:
      "host-backed; documented surface behaves equivalently on default path (audit §5)",
  },
  expo: {
    status: "partial",
    limits:
      "works for named subset; silent-fake corners and missing props in audit §5, Wave B owns fixes",
  },
  "expo-audio": {
    status: "partial",
    limits:
      "works for named subset; silent-fake corners and missing props in audit §5, Wave B owns fixes",
  },
  "expo-video": {
    status: "partial",
    limits:
      "works for named subset; silent-fake corners and missing props in audit §5, Wave B owns fixes",
  },
  "expo-image": {
    status: "partial",
    limits:
      "Wave B: silent fakes killed, real-or-loud; remaining named limits in audit Wave B section",
  },
  "expo-clipboard": {
    status: "partial",
    limits:
      "works for named subset; silent-fake corners and missing props in audit §5, Wave B owns fixes",
  },
  "expo-file-system": {
    status: "partial",
    limits:
      "Wave B: silent fakes killed, real-or-loud; remaining named limits in audit Wave B section",
  },
  "expo-secure-store": {
    status: "partial",
    limits:
      "Wave B: silent fakes killed, real-or-loud; remaining named limits in audit Wave B section",
  },
  "expo-linking": {
    status: "partial",
    limits:
      "Wave B: silent fakes killed, real-or-loud; remaining named limits in audit Wave B section",
  },
  "expo-notifications": {
    status: "partial",
    limits:
      "Wave B: silent fakes killed, real-or-loud; remaining named limits in audit Wave B section",
  },
  "expo-media-library": {
    status: "partial",
    limits:
      "Wave B: silent fakes killed, real-or-loud; remaining named limits in audit Wave B section",
  },
  "expo-image-picker": {
    status: "partial",
    limits:
      "works for named subset; silent-fake corners and missing props in audit §5, Wave B owns fixes",
  },
  "expo-document-picker": {
    status: "partial",
    limits:
      "works for named subset; silent-fake corners and missing props in audit §5, Wave B owns fixes",
  },
  "expo-location": {
    status: "partial",
    limits:
      "sevyn-locationd (2027-01-01): GPS NMEA/manual/IP providers, watch, heading from GPS course, geofencing + background task delivery while app process lives; no compass, no OS background scheduler",
  },
  "expo-web-browser": {
    status: "partial",
    limits:
      "Wave B: silent fakes killed, real-or-loud; remaining named limits in audit Wave B section",
  },
  "expo-auth-session": {
    status: "partial",
    limits:
      "Wave B: silent fakes killed, real-or-loud; remaining named limits in audit Wave B section",
  },
  "expo-sharing": {
    status: "partial",
    limits:
      "Wave B: silent fakes killed, real-or-loud; remaining named limits in audit Wave B section",
  },
  "expo-symbols": {
    status: "partial",
    limits:
      "works for named subset; silent-fake corners and missing props in audit §5, Wave B owns fixes",
  },
  "expo-constants": {
    status: "partial",
    limits:
      "Wave B: silent fakes killed, real-or-loud; remaining named limits in audit Wave B section",
  },
  "expo-device": {
    status: "partial",
    limits:
      "Wave B: silent fakes killed, real-or-loud; remaining named limits in audit Wave B section",
  },
  "expo-status-bar": {
    status: "partial",
    limits:
      "works for named subset; silent-fake corners and missing props in audit §5, Wave B owns fixes",
  },
  "expo-tracking-transparency": {
    status: "partial",
    limits:
      "Wave B: silent fakes killed, real-or-loud; remaining named limits in audit Wave B section",
  },
  "expo-haptics": {
    status: "partial",
    limits:
      "works for named subset; silent-fake corners and missing props in audit §5, Wave B owns fixes",
  },
  "expo-keep-awake": {
    status: "partial",
    limits:
      "works for named subset; silent-fake corners and missing props in audit §5, Wave B owns fixes",
  },
  "expo-background-task": {
    status: "partial",
    limits:
      "Wave B: silent fakes killed, real-or-loud; remaining named limits in audit Wave B section",
  },
  "expo-task-manager": {
    status: "partial",
    limits:
      "Wave B: silent fakes killed, real-or-loud; remaining named limits in audit Wave B section",
  },
  "expo-widgets": {
    status: "partial",
    limits:
      "Wave B: silent fakes killed, real-or-loud; remaining named limits in audit Wave B section",
  },
  "expo-localization": {
    status: "partial",
    limits:
      "Wave B: silent fakes killed, real-or-loud; remaining named limits in audit Wave B section",
  },
  "expo-sqlite": {
    status: "partial",
    limits:
      "Wave B: silent fakes killed, real-or-loud; remaining named limits in audit Wave B section",
  },
  "expo-glass-effect": {
    status: "partial",
    limits:
      "works for named subset; silent-fake corners and missing props in audit §5, Wave B owns fixes",
  },
  "@expo/ui": {
    status: "partial",
    limits:
      "works for named subset; silent-fake corners and missing props in audit §5, Wave B owns fixes",
  },
  "expo-apple-authentication": {
    status: "loud-unsupported",
    limits:
      "primary function unavailable; rejects/warns ERR_SEVYNOS_UNSUPPORTED, never fake success",
  },
  "expo-iap": {
    status: "loud-unsupported",
    limits:
      "primary function unavailable; rejects/warns ERR_SEVYNOS_UNSUPPORTED, never fake success",
  },
  "expo-screen-capture": {
    status: "loud-unsupported",
    limits:
      "primary function unavailable; rejects/warns ERR_SEVYNOS_UNSUPPORTED, never fake success",
  },
  "expo-splash-screen": {
    status: "loud-unsupported",
    limits:
      "primary function unavailable; rejects/warns ERR_SEVYNOS_UNSUPPORTED, never fake success",
  },
  "expo-updates": {
    status: "loud-unsupported",
    limits:
      "primary function unavailable; rejects/warns ERR_SEVYNOS_UNSUPPORTED, never fake success",
  },
};
const EXPO_UNMAPPED_LOUD = {
  "expo-camera": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-av": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-sensors": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-battery": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-brightness": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-calendar": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-contacts": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-mail-composer": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-print": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-speech": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-network": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-cellular": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-application": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-asset": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-manifests": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-router": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-navigation-bar": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-system-ui": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-background-fetch": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-store-review": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-intent-launcher": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-random": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-barcode-scanner": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-face-detector": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-gl": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
  "expo-maps": {
    status: "loud-unsupported",
    limits:
      "not implemented on SevynOS yet; import resolves, any use throws ERR_SEVYNOS_UNSUPPORTED naming the module",
  },
};
module.exports = { EXPO_MODULES, EXPO_UNMAPPED_LOUD };
