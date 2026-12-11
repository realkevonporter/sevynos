"use strict";
// Node test for stub-expo-secure-store.js + stub-expo-file-system.js
// (login persistence). Run: node v2/tokrah/shim/test-stub-secure-store.js
//
// The fake Sevyn host here is backed by files in a temp dir — the
// same contract as the real host's Sevyn.secureStore*/appFile*
// (sevyn-rn-host.cc installSevyn over secure-store.h, whose sealing
// and isolation are proven by test-secure-store.cc). "Relaunch" =
// fresh require + fresh fake instance over the same dir: exactly
// the phase A/B shape that used to lose Tokrah's session.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-shim-test-"));
const storeFile = path.join(dir, "store.json");
const filesDir = path.join(dir, "files");
fs.mkdirSync(filesDir, { recursive: true });

function fakeHost() {
  const load = () =>
    fs.existsSync(storeFile) ? JSON.parse(fs.readFileSync(storeFile, "utf8")) : {};
  const save = (m) => fs.writeFileSync(storeFile, JSON.stringify(m));
  return {
    secureStoreGet: (k) => {
      const m = load();
      return k in m ? m[k] : null;
    },
    secureStoreSet: (k, v) => {
      const m = load();
      m[k] = v;
      save(m);
      return true;
    },
    secureStoreDelete: (k) => {
      const m = load();
      delete m[k];
      save(m);
      return true;
    },
    appFileRead: (rel) => {
      const p = path.join(filesDir, rel);
      return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
    },
    appFileWrite: (rel, data) => {
      const p = path.join(filesDir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, data);
      return true;
    },
    appFileDelete: (rel) => {
      fs.rmSync(path.join(filesDir, rel), { force: true });
      return true;
    },
    appFileInfo: (rel) => {
      const p = path.join(filesDir, rel);
      if (!fs.existsSync(p)) return { exists: false, size: 0, modificationTime: 0 };
      const st = fs.statSync(p);
      return {
        exists: true,
        size: st.size,
        modificationTime: Math.floor(st.mtimeMs / 1000),
      };
    },
  };
}

function freshShims() {
  for (const name of ["./stub-expo-secure-store", "./stub-expo-file-system"])
    delete require.cache[require.resolve(name)];
  return {
    SecureStore: require("./stub-expo-secure-store"),
    FileSystem: require("./stub-expo-file-system"),
  };
}

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log("ok - " + name);
}

(async () => {
  // Phase A — sign in (Tokrah's exact key/file shapes).
  global.Sevyn = fakeHost();
  let { SecureStore, FileSystem } = freshShims();
  await SecureStore.setItemAsync("accessToken", "mock-access-token", {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  });
  await SecureStore.setItemAsync(
    "tokrah.account-sessions.v1",
    JSON.stringify({ activeId: 42, ids: [42] }),
  );
  const profile = new FileSystem.File(
    FileSystem.Paths.document,
    "tokrah-account-user-42.json",
  );
  if (!profile.exists) profile.create({ overwrite: true });
  profile.write(JSON.stringify({ id: 42, username: "mock" }));
  check(
    "phase A token round-trips",
    (await SecureStore.getItemAsync("accessToken")) === "mock-access-token",
  );

  // Phase B — relaunch: fresh JS state, same host storage.
  global.Sevyn = fakeHost();
  ({ SecureStore, FileSystem } = freshShims());
  check(
    "relaunch: accessToken survives (feed, not login)",
    (await SecureStore.getItemAsync("accessToken")) === "mock-access-token",
  );
  const index = JSON.parse(await SecureStore.getItemAsync("tokrah.account-sessions.v1"));
  check("relaunch: session index survives", index.activeId === 42);
  const restored = new FileSystem.File(
    FileSystem.Paths.document,
    "tokrah-account-user-42.json",
  );
  check("relaunch: saved profile exists", restored.exists);
  check(
    "relaunch: saved profile text() parses",
    JSON.parse(await restored.text()).username === "mock",
  );
  check("missing key is null", (await SecureStore.getItemAsync("nope")) === null);

  // Sign-out + legacy string API.
  await SecureStore.deleteItemAsync("accessToken");
  check("delete removes token", (await SecureStore.getItemAsync("accessToken")) === null);
  await FileSystem.writeAsStringAsync(
    FileSystem.documentDirectory + "legacy.txt",
    "hello",
  );
  check(
    "legacy write/read round-trips",
    (await FileSystem.readAsStringAsync(FileSystem.documentDirectory + "legacy.txt")) ===
      "hello",
  );
  const info = await FileSystem.getInfoAsync(FileSystem.documentDirectory + "legacy.txt");
  check("legacy getInfoAsync", info.exists && info.size === 5);

  // No host (Node harness): within-launch memory fallback.
  delete global.Sevyn;
  ({ SecureStore } = freshShims());
  SecureStore.setItem("k", "v");
  check("no-host fallback round-trips", SecureStore.getItem("k") === "v");
  check(
    "isAvailableAsync false without host",
    (await SecureStore.isAvailableAsync()) === false,
  );

  console.log(`SHIM TEST PASSED (${passed} checks)`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
