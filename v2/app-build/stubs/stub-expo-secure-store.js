// SevynOS — expo-secure-store backed by the host's sealed per-app
// store (v2/rn/host/secure-store.h via Sevyn.secureStore*).
//
// Tokens written at sign-in survive app relaunch and reboot, sealed
// with AES-256-GCM under a per-app key on the data disk. The appId
// is the host's own --app argument — JS cannot name another app's
// store. When there is no host (Node harness), values fall back to
// an in-memory map so bundle tests still round-trip within a
// launch; that fallback warns loudly once, because in-memory values
// are neither secure nor persistent, and isAvailableAsync reports
// false for it. On device the host is always present, and a store
// failure throws instead of silently losing the session.
//
// Options honesty (the old stub silently dropped all of them):
//   requireAuthentication — there is no biometric/passcode gate on
//     the sealed store yet, so asking for one THROWS
//     ERR_SEVYNOS_UNSUPPORTED. Silently storing a value the caller
//     believes is biometric-gated would be a security lie.
//   keychainService / accessGroup — SevynOS has one sealed store
//     per app, no keychain services or access groups. Passing them
//     warns loudly (once per option) and the value lands in the
//     app's own store; it is NOT shared with any access group.
//   keychainAccessible — the sealed store's accessibility class is
//     fixed by the host; a requested class warns and is not applied.
//   authenticationPrompt — only meaningful with
//     requireAuthentication, which throws; alone it warns.
// canUseBiometricAuthentication() is a truthful false: SevynOS
// exposes no biometric hardware/API to apps today.
"use strict";
const { unsupportedError, warnUnsupported } = require("./unsupported.js");

const memory = new Map();
let warnedMemory = false;

function host() {
  if (
    typeof Sevyn !== "undefined" &&
    Sevyn &&
    typeof Sevyn.secureStoreGet === "function" &&
    typeof Sevyn.secureStoreSet === "function" &&
    typeof Sevyn.secureStoreDelete === "function"
  )
    return Sevyn;
  return null;
}

function checkOptions(options, op) {
  if (!options || typeof options !== "object") return;
  if (options.requireAuthentication)
    throw unsupportedError(
      "expo-secure-store." +
        op +
        "() with requireAuthentication (no biometric/passcode gate " +
        "exists on the SevynOS sealed store; refusing to store or " +
        "read the value ungated)",
    );
  if (options.keychainService)
    warnUnsupported(
      "expo-secure-store keychainService option (ignored: one sealed " +
        "store per app, no keychain services)",
    );
  if (options.accessGroup)
    warnUnsupported(
      "expo-secure-store accessGroup option (ignored: the value stays " +
        "in this app's own sealed store and is not shared)",
    );
  if (options.keychainAccessible !== undefined)
    warnUnsupported(
      "expo-secure-store keychainAccessible option (ignored: the " +
        "sealed store's accessibility class is fixed by the host)",
    );
  if (options.authenticationPrompt)
    warnUnsupported(
      "expo-secure-store authenticationPrompt option (ignored: no " +
        "authentication prompt exists without requireAuthentication)",
    );
}

function memoryFallback() {
  if (!warnedMemory) {
    warnedMemory = true;
    warnUnsupported(
      "expo-secure-store host store (no Sevyn host: values are held " +
        "in memory only — not secure, not persistent)",
    );
  }
  return memory;
}

function getItem(key, options) {
  checkOptions(options, "getItem");
  const h = host();
  if (h) return h.secureStoreGet(String(key));
  const store = memoryFallback();
  return store.has(key) ? store.get(key) : null;
}

function setItem(key, value, options) {
  checkOptions(options, "setItem");
  const h = host();
  if (h) {
    h.secureStoreSet(String(key), String(value));
    return;
  }
  memoryFallback().set(key, value);
}

function deleteItem(key, options) {
  checkOptions(options, "deleteItem");
  const h = host();
  if (h) {
    h.secureStoreDelete(String(key));
    return;
  }
  memoryFallback().delete(key);
}

module.exports = {
  getItemAsync: (key, options) => Promise.resolve().then(() => getItem(key, options)),
  setItemAsync: (key, value, options) =>
    Promise.resolve().then(() => setItem(key, value, options)),
  deleteItemAsync: (key, options) =>
    Promise.resolve().then(() => deleteItem(key, options)),
  getItem,
  setItem,
  deleteItem,
  isAvailableAsync: () => Promise.resolve(host() !== null),
  // Truthful false: no biometric hardware/API is exposed to apps.
  // If a future host provides one, this reads it.
  canUseBiometricAuthentication: () => {
    const h = typeof Sevyn !== "undefined" && Sevyn ? Sevyn : null;
    return !!(h && h.canUseBiometricAuthentication === true);
  },
  AFTER_FIRST_UNLOCK: 0,
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  ALWAYS: 2,
  WHEN_PASSCODE_SET: 3,
  WHEN_UNLOCKED: 4,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
};
