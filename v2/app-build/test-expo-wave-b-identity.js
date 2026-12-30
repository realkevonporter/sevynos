// Wave B identity slice gate: expo-auth-session, expo-constants,
// expo-device, expo-localization, expo-secure-store, expo-linking.
// Real host values or honest nulls/loud failures — no silent fakes
// (RN-GAP-AUDIT-20261230.md §5). Run: node test-expo-wave-b-identity.js
"use strict";
const assert = require("assert");
const path = require("path");
const nodeCrypto = require("crypto");

let n = 0;
const ok = (c, m) => {
  assert(c, m);
  n++;
};

// Fresh module instance per scenario: host globals and warn-once
// state must not leak between cases.
function fresh(file) {
  for (const key of Object.keys(require.cache))
    if (key.includes(path.join("app-build", "stubs"))) delete require.cache[key];
  return require(path.join(__dirname, "stubs", file));
}

function captureErrors(fn) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  const restore = () => {
    console.error = original;
    return lines;
  };
  let result;
  try {
    result = fn();
  } catch (e) {
    restore();
    throw e;
  }
  if (result && typeof result.then === "function")
    return result.then(
      (v) => ({ value: v, lines: restore() }),
      (e) => {
        restore();
        throw e;
      },
    );
  return { value: result, lines: restore() };
}

const realCrypto = globalThis.crypto;
function setCrypto(value) {
  Object.defineProperty(globalThis, "crypto", {
    value,
    configurable: true,
    writable: true,
  });
}

(async () => {
  // ------------------------------------------------ auth-session
  delete global.Sevyn;
  setCrypto(realCrypto);
  const Auth = fresh("stub-expo-auth-session.js");
  const req1 = new Auth.AuthRequest({ clientId: "c", redirectUri: "app://auth" });
  const req2 = new Auth.AuthRequest({ clientId: "c", redirectUri: "app://auth" });
  ok(
    /^[A-Za-z0-9_-]{43}$/.test(req1.codeVerifier),
    "PKCE verifier is 32 CSPRNG bytes, base64url",
  );
  ok(/^[A-Za-z0-9_-]{22}$/.test(req1.state), "state is 16 CSPRNG bytes, base64url");
  ok(
    req1.codeVerifier !== req2.codeVerifier && req1.state !== req2.state,
    "verifier/state differ per request",
  );
  const url = await req1.makeAuthUrlAsync({
    authorizationEndpoint: "https://idp.test/authorize",
  });
  const challenge = new URL(url).searchParams.get("code_challenge");
  const expected = nodeCrypto
    .createHash("sha256")
    .update(req1.codeVerifier)
    .digest("base64url");
  ok(challenge === expected, "S256 challenge matches verifier (no Buffer)");
  ok(new URL(url).searchParams.get("state") === req1.state, "auth URL carries state");

  // No CSPRNG: throw loud, never Math.random.
  let mathRandomCalls = 0;
  const realRandom = Math.random;
  Math.random = () => {
    mathRandomCalls++;
    return realRandom();
  };
  try {
    setCrypto(undefined);
    assert.throws(
      () => new (fresh("stub-expo-auth-session.js").AuthRequest)({}),
      (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED" && /Math\.random/.test(e.message),
    );
    n++;
    // The env.js Math.random shim shape must not be trusted either.
    setCrypto({
      getRandomValues: (arr) => {
        for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
        return arr;
      },
    });
    assert.throws(
      () => new (fresh("stub-expo-auth-session.js").AuthRequest)({}),
      (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
    );
    n++;
  } finally {
    Math.random = realRandom;
    setCrypto(realCrypto);
  }
  ok(mathRandomCalls === 0, "PKCE never touches Math.random");

  const Auth2 = fresh("stub-expo-auth-session.js");
  global.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
  await assert.rejects(
    () => Auth2.fetchDiscoveryAsync("https://idp.test"),
    /discovery failed: HTTP 404/,
  );
  n++;
  await assert.rejects(
    () => Auth2.revokeAsync({ token: "t", clientId: "c" }, {}),
    (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
  );
  n++;
  global.fetch = async (endpoint, init) => {
    ok(endpoint === "https://idp.test/token", "refresh hits token endpoint");
    ok(String(init.body).includes("grant_type=refresh_token"), "refresh grant type");
    return {
      ok: true,
      json: async () => ({ access_token: "a2", refresh_token: "r2", expires_in: 60 }),
    };
  };
  const refreshed = await Auth2.refreshAsync(
    { refreshToken: "r1", clientId: "c" },
    { tokenEndpoint: "https://idp.test/token" },
  );
  ok(
    refreshed.accessToken === "a2" && refreshed.refreshToken === "r2",
    "refresh returns real tokens",
  );

  // --------------------------------------------------- constants
  global.Sevyn = { appId: "test.app" };
  let C = fresh("stub-expo-constants.js").default;
  ok(
    C.expoConfig.slug === "test.app" && C.expoConfig.name === "test.app",
    "constants slug/name from appId",
  );
  ok(C.expoConfig.extra === null, "expoConfig.extra null, not fabricated");
  ok(C.expoConfig.scheme === null, "expoConfig.scheme null, not fabricated");
  ok(
    C.expoConfig.android === null && C.expoConfig.ios === null,
    "no borrowed android/ios identity",
  );
  ok(C.deviceYearClass === null, "deviceYearClass null, not current year");
  ok(C.installationId === null, "installationId null, not appId");
  ok(C.deviceName === null, "deviceName null without host value");
  ok(C.systemFonts === null, "systemFonts null, not []");
  ok(C.manifest === null, "manifest null, not {}");
  ok(C.statusBarHeight === null, "statusBarHeight null without host metric");
  ok(
    C.nativeAppVersion === null && C.nativeBuildVersion === null,
    "native version/build null unknown",
  );
  ok(C.isDevice === true, "isDevice true with host");

  global.Sevyn = {
    appId: "test.app",
    appName: "Test App",
    topBarHeight: 28,
    scheme: "testapp",
    expoExtra: { apiUrl: "https://api.test" },
    installationId: "install-123",
    deviceYearClass: 2021,
    systemFonts: ["Inter"],
    listApps: () => [
      { id: "other.app", name: "Other", version: "0.1", build: 1 },
      { id: "test.app", name: "Test App", version: "2.3.4", build: 42 },
    ],
    exec: (cmd) =>
      cmd === "sevyn files cat /proc/sys/kernel/hostname" ? "0\ngf65\n" : "1\nnope\n",
  };
  C = fresh("stub-expo-constants.js").default;
  ok(C.expoConfig.name === "Test App", "expoConfig.name from host appName");
  ok(C.expoConfig.version === "2.3.4", "expoConfig.version from registry row");
  ok(C.expoConfig.scheme === "testapp", "expoConfig.scheme from host");
  ok(C.expoConfig.extra.apiUrl === "https://api.test", "expoConfig.extra from host");
  ok(C.installationId === "install-123", "installationId from host");
  ok(C.deviceYearClass === 2021, "deviceYearClass from host");
  ok(C.deviceName === "gf65", "deviceName from real hostname");
  ok(C.statusBarHeight === 28, "statusBarHeight from real topBarHeight");
  ok(C.nativeBuildVersion === "42", "nativeBuildVersion from registry build");
  ok(C.linkingUri === "testapp://", "linkingUri from real scheme");
  ok(
    Array.isArray(C.systemFonts) && C.systemFonts[0] === "Inter",
    "systemFonts from host",
  );

  delete global.Sevyn;
  C = fresh("stub-expo-constants.js").default;
  ok(C.isDevice === false && C.expoConfig.slug === null, "off-host constants honest");

  // ------------------------------------------------------ device
  global.Sevyn = { appId: "test.app", width: 800 };
  let D = fresh("stub-expo-device.js");
  ok(
    D.brand === null && D.manufacturer === null,
    "brand/manufacturer null, not Sevyn/SevynOS",
  );
  ok(
    D.modelName === null && D.modelId === null && D.deviceName === null,
    "model/device name null unknown",
  );
  ok(
    D.osName === "SevynOS" && D.osVersion === null,
    "osName real, osVersion null not 1.0",
  );
  ok(D.deviceYearClass === null, "device year class null");
  ok(D.totalMemory === null, "totalMemory null unknown");
  ok(D.deviceType === D.DeviceType.UNKNOWN, "narrow window is not a phone");
  ok((await D.getUptimeAsync()) === null, "uptime null unknown, not app uptime");
  ok((await D.getDeviceYearClassAsync()) === null, "async year class null");
  ok((await D.getMaxMemoryAsync()) === null, "maxMemory null unknown");

  global.Sevyn = { appId: "test.app", screenWidth: 1400 };
  D = fresh("stub-expo-device.js");
  ok(D.deviceType === D.DeviceType.DESKTOP, "desktop-sized surface is DESKTOP");

  const files = {
    "/proc/meminfo": "MemTotal:       16384000 kB\nMemFree: 1 kB\n",
    "/sys/class/dmi/id/sys_vendor": "Micro-Star International Co., Ltd.\n",
    "/sys/class/dmi/id/product_name": "GF65 Thin 10UE\n",
    "/proc/sys/kernel/hostname": "gf65\n",
    "/usr/share/sevyn/os-version": "2026.12.30\n",
    "/proc/uptime": "123456.78 9999.0\n",
  };
  global.Sevyn = {
    appId: "test.app",
    width: 1400,
    exec: (cmd) => {
      const pathArg = cmd.replace("sevyn files cat ", "");
      return pathArg in files ? "0\n" + files[pathArg] : "1\nmissing\n";
    },
    execAsync: async (cmd) => global.Sevyn.exec(cmd),
  };
  D = fresh("stub-expo-device.js");
  ok(D.totalMemory === 16384000 * 1024, "totalMemory real from MemTotal");
  ok(D.brand === "Micro-Star International Co., Ltd.", "brand real from DMI vendor");
  ok(D.modelName === "GF65 Thin 10UE", "modelName real from DMI product");
  ok(D.deviceName === "gf65", "deviceName real hostname");
  ok(D.osVersion === "2026.12.30", "osVersion real from os-version file");
  ok((await D.getUptimeAsync()) === 123456, "uptime real from /proc/uptime");

  files["/sys/class/dmi/id/product_name"] = "To be filled by O.E.M.\n";
  D = fresh("stub-expo-device.js");
  ok(D.modelName === null, "DMI placeholder is null, not a model name");

  // ------------------------------------------------ localization
  global.Sevyn = { appId: "test.app", locale: "de-DE" };
  let L = fresh("stub-expo-localization.js");
  let loc = L.getLocales()[0];
  ok(loc.languageCode === "de" && loc.regionCode === "DE", "de-DE language/region");
  ok(
    loc.decimalSeparator === "," && loc.digitGroupingSeparator === ".",
    "de-DE separators real Intl",
  );
  ok(loc.currencyCode === "EUR" && loc.currencySymbol === "€", "de-DE currency EUR");
  ok(
    loc.measurementSystem === "metric" && loc.temperatureUnit === "celsius",
    "de-DE metric/celsius",
  );
  let cal = L.getCalendars()[0];
  ok(cal.uses24hourClock === true, "de-DE 24h clock real");
  ok(cal.firstWeekday === 2, "de-DE first weekday Monday (expo 2)");
  ok(
    cal.calendar === "gregory" && typeof cal.timeZone === "string",
    "calendar/timeZone real Intl",
  );

  global.Sevyn = { appId: "test.app", locale: "en-US" };
  L = fresh("stub-expo-localization.js");
  loc = L.getLocales()[0];
  ok(
    loc.decimalSeparator === "." && loc.digitGroupingSeparator === ",",
    "en-US separators",
  );
  ok(loc.currencyCode === "USD" && loc.currencySymbol === "$", "en-US currency USD");
  ok(
    loc.measurementSystem === "us" && loc.temperatureUnit === "fahrenheit",
    "en-US us/fahrenheit",
  );
  cal = L.getCalendars()[0];
  ok(cal.uses24hourClock === false, "en-US 12h clock real");
  ok(cal.firstWeekday === 1, "en-US first weekday Sunday (expo 1)");

  global.Sevyn = { appId: "test.app", locale: "ar-EG" };
  L = fresh("stub-expo-localization.js");
  ok(L.getLocales()[0].textDirection === "rtl" && L.isRTL === true, "ar-EG rtl real");
  ok(L.getLocales()[0].currencyCode === "EGP", "ar-EG currency EGP");

  // OS settings path: language + region settings complete the tag.
  global.Sevyn = {
    appId: "test.app",
    exec: (cmd) =>
      cmd === "sevyn settings get language"
        ? "0\nlanguage=fr\n"
        : cmd === "sevyn settings get region"
          ? "0\nregion=FR\n"
          : "1\nnope\n",
  };
  L = fresh("stub-expo-localization.js");
  loc = L.getLocales()[0];
  ok(
    loc.languageTag === "fr-FR" && loc.currencyCode === "EUR",
    "locale from OS language/region settings",
  );

  // Bare language, no region anywhere: region-derived fields null.
  global.Sevyn = { appId: "test.app", locale: "en" };
  L = fresh("stub-expo-localization.js");
  loc = L.getLocales()[0];
  ok(loc.regionCode === null && loc.currencyCode === null, "no region -> currency null");
  ok(
    loc.measurementSystem === null && loc.temperatureUnit === null,
    "no region -> measurement/temp null",
  );

  // ------------------------------------------------- secure-store
  const sealed = new Map();
  global.Sevyn = {
    appId: "test.app",
    secureStoreGet: (k) => (sealed.has(k) ? sealed.get(k) : null),
    secureStoreSet: (k, v) => sealed.set(k, v),
    secureStoreDelete: (k) => sealed.delete(k),
  };
  let SS = fresh("stub-expo-secure-store.js");
  ok(
    SS.canUseBiometricAuthentication() === false,
    "canUseBiometricAuthentication truthful false",
  );
  ok((await SS.isAvailableAsync()) === true, "secure store available with host");
  await SS.setItemAsync("token", "abc");
  ok((await SS.getItemAsync("token")) === "abc", "secure store round-trip");

  assert.throws(
    () => SS.setItem("gated", "x", { requireAuthentication: true }),
    (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
  );
  n++;
  ok(!sealed.has("gated"), "requireAuthentication value NOT stored ungated");
  await assert.rejects(
    () => SS.getItemAsync("token", { requireAuthentication: true }),
    (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
  );
  n++;
  await assert.rejects(
    () => SS.deleteItemAsync("token", { requireAuthentication: true }),
    (e) => e.code === "ERR_SEVYNOS_UNSUPPORTED",
  );
  n++;
  ok(sealed.get("token") === "abc", "requireAuthentication delete did not delete");

  let captured = await captureErrors(async () => {
    await SS.setItemAsync("svc", "v", { keychainService: "com.example" });
    await SS.setItemAsync("grp", "v", { accessGroup: "group.example" });
    await SS.setItemAsync("acc", "v", { keychainAccessible: SS.WHEN_UNLOCKED });
  });
  ok(
    captured.lines.some((l) => l.includes("keychainService")),
    "keychainService warns loud",
  );
  ok(
    captured.lines.some((l) => l.includes("accessGroup")),
    "accessGroup warns loud",
  );
  ok(
    captured.lines.some((l) => l.includes("keychainAccessible")),
    "keychainAccessible warns loud",
  );
  ok(sealed.get("svc") === "v", "warned options still store in app store");

  delete global.Sevyn;
  SS = fresh("stub-expo-secure-store.js");
  ok((await SS.isAvailableAsync()) === false, "off-host secure store unavailable");
  captured = await captureErrors(async () => {
    await SS.setItemAsync("k", "v");
    return SS.getItemAsync("k");
  });
  ok(captured.value === "v", "off-host memory round-trip for harness");
  ok(
    captured.lines.some((l) => l.includes("in memory only")),
    "off-host memory fallback warns loud",
  );

  // ----------------------------------------------------- linking
  let statusSet = null;
  global.Sevyn = {
    appId: "test.app",
    setStatus: (k, v) => {
      statusSet = [k, v];
    },
    execAsync: async (cmd) => {
      ok(cmd === "sevyn app launch settings", "openSettings launches settings");
      return "0\n{}\n";
    },
  };
  let Linking = fresh("stub-expo-linking.js");
  await Linking.openSettings();
  n++;
  ok(
    statusSet && statusSet[0] === "settings.section",
    "openSettings sets privacy section",
  );

  global.Sevyn = {
    appId: "test.app",
    execAsync: async () => '1\n{"error":"settings unavailable"}\n',
  };
  Linking = fresh("stub-expo-linking.js");
  await assert.rejects(() => Linking.openSettings(), /settings unavailable/);
  n++;

  global.Sevyn = { appId: "test.app", exec: () => "1\nlaunch refused\n" };
  Linking = fresh("stub-expo-linking.js");
  await assert.rejects(() => Linking.openSettings(), /launch refused/);
  n++;

  delete global.Sevyn;
  Linking = fresh("stub-expo-linking.js");
  await assert.rejects(() => Linking.openSettings(), /host unavailable/);
  n++;

  console.log("expo-wave-b-identity: " + n + " passed");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
