// SevynOS — expo-secure-store backed by the host's sealed per-app
// store (v2/rn/host/secure-store.h via Sevyn.secureStore*).
//
// This replaces the M6 in-memory Map stub: tokens written at
// sign-in now survive app relaunch and reboot, sealed with
// AES-256-GCM under a per-app key on the data disk. The appId is
// the host's own --app argument — JS cannot name another app's
// store. When there is no host (Node harness), values fall back
// to an in-memory map so bundle tests still round-trip within a
// launch; on device the host is always present, and a store
// failure throws instead of silently losing the session.
const memory = new Map();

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

function getItem(key) {
  const h = host();
  if (h) return h.secureStoreGet(String(key));
  return memory.has(key) ? memory.get(key) : null;
}

function setItem(key, value) {
  const h = host();
  if (h) {
    h.secureStoreSet(String(key), String(value));
    return;
  }
  memory.set(key, value);
}

function deleteItem(key) {
  const h = host();
  if (h) {
    h.secureStoreDelete(String(key));
    return;
  }
  memory.delete(key);
}

module.exports = {
  getItemAsync: (key) => Promise.resolve().then(() => getItem(key)),
  setItemAsync: (key, value) => Promise.resolve().then(() => setItem(key, value)),
  deleteItemAsync: (key) => Promise.resolve().then(() => deleteItem(key)),
  getItem,
  setItem,
  deleteItem,
  isAvailableAsync: () => Promise.resolve(host() !== null),
  AFTER_FIRST_UNLOCK: 0,
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  ALWAYS: 2,
  WHEN_PASSCODE_SET: 3,
  WHEN_UNLOCKED: 4,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
};
