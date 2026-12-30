"use strict";
// Catalog publisher parsing for the modern Store app.
const assert = require("node:assert/strict");
const esbuild = require("esbuild");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-store-catalog-test-"));
const entry = path.join(tmpDir, "entry.mjs");
const bundle = path.join(tmpDir, "bundle.cjs");
fs.writeFileSync(
  entry,
  "export * as store from " +
    JSON.stringify(path.join(__dirname, "..", "src", "Store.tsx")) +
    ";\n",
);
esbuild.buildSync({
  entryPoints: [entry],
  bundle: true,
  format: "cjs",
  platform: "node",
  outfile: bundle,
  logLevel: "silent",
  jsx: "automatic",
  // Real @expo/vector-icons in Store.tsx: same resolution as
  // build-app.mjs (host adapter + real expo-font, font files are
  // bundle assets, package ships JSX in .js).
  alias: {
    "react-native": path.join(
      __dirname, "..", "..", "app-build", "react-native-adapter.js"),
    "expo-font": path.join(
      __dirname, "..", "..", "app-build", "stubs", "expo-font.js"),
  },
  loader: { ".ttf": "empty", ".otf": "empty", ".js": "jsx" },
  define: { __DEV__: "false" },
});
globalThis.Sevyn = {
  log() {},
  width: 800,
  height: 500,
  appId: "store",
  listApps: () => [],
};
const { store } = require(bundle);
assert.equal(store.CATALOG_URL, "https://api.sevynos.org/store/catalog.json");
assert.equal(store.CATALOG_FALLBACK_URL, "https://store.sevynos.org/catalog.json");
const base = {
  id: "x",
  name: "X",
  version: "1.0.0",
  build: 2,
  description: "d",
  category: "Utilities",
  icon: "/icons/x.png",
  permissions: [],
  signature: "self-signed",
  bundle: "/store/bundles/x.sevyn",
  featured: true,
};
const cat = (apps) => JSON.stringify({ version: 1, updated: "2026-12-18", apps });
let r = store.parseCatalog(
  cat([
    {
      ...base,
      publisherType: "company",
      publisherId: "acme",
      publisherName: "Acme Inc.",
      sizeBytes: 2048,
      publishedAt: "2026-12-18T00:00:00Z",
    },
  ]),
);
assert.equal(r.ok, true);
assert.equal(store.developerName(r.catalog.apps[0]), "Acme Inc.");
assert.equal(store.developerKind(r.catalog.apps[0]), "Company");
assert.equal(store.isVerifiedDeveloper(r.catalog.apps[0]), false);
r = store.parseCatalog(
  cat([
    {
      ...base,
      publisherType: "individual",
      publisherId: "jane",
      publisherName: "Jane Doe",
    },
  ]),
);
assert.equal(store.developerKind(r.catalog.apps[0]), "Individual developer");
r = store.parseCatalog(
  cat([
    {
      ...base,
      signature: "trusted",
      publisherType: "company",
      publisherId: "sevynos",
      publisherName: "SevynOS",
    },
  ]),
);
assert.equal(store.isVerifiedDeveloper(r.catalog.apps[0]), true);
r = store.parseCatalog(cat([base]));
assert.equal(r.catalog.apps[0].publisherName, "SevynOS");
assert.equal(store.formatSize(2048), "2 KB");

// Curated web apps (sevyn web pwa-catalog): only webApp:true
// entries render, defaults fill the cosmetic fields, and a silent
// daemon is an honest error — never a faked list.
const webApp = {
  key: "office",
  id: "pwa-office",
  name: "Microsoft 365 Office",
  description: "Word, Excel and PowerPoint on the web.",
  category: "Productivity",
  startUrl: "https://www.office.com/",
  host: "www.office.com",
  color: "#d83b01",
  glyph: "O",
  display: "standalone",
  webApp: true,
};
let w = store.parsePwaCatalogReply(0, JSON.stringify({ apps: [webApp] }));
assert.equal(w.ok, true);
assert.equal(w.apps[0].key, "office");
assert.equal(w.apps[0].host, "www.office.com");
assert.equal(w.apps[0].webApp, true);
w = store.parsePwaCatalogReply(
  0,
  JSON.stringify({ apps: [{ ...webApp, webApp: false }, webApp] }),
);
assert.equal(w.ok, true);
assert.equal(w.apps.length, 1); // non-webApp entries never render
w = store.parsePwaCatalogReply(
  0,
  JSON.stringify({
    apps: [{ key: "x", id: "pwa-x", name: "X", host: "x.com", webApp: true }],
  }),
);
assert.equal(w.ok, true);
assert.equal(w.apps[0].glyph, "X");
assert.equal(w.apps[0].category, "Web");
w = store.parsePwaCatalogReply(3, JSON.stringify({ error: "daemon-not-running" }));
assert.equal(w.ok, false);
assert.equal(w.error, "daemon-not-running");
w = store.parsePwaCatalogReply(0, "not json");
assert.equal(w.ok, false);
w = store.parsePwaCatalogReply(0, JSON.stringify({ apps: [{ webApp: true }] }));
assert.equal(w.ok, false);

// Install command shape: webd packages, appd installs, args quoted.
assert.equal(
  store.pwaCatalogInstallCommand("office"),
  'sevyn web pwa-catalog-install "office"',
);
assert.equal(
  store.pwaAppInstallCommand("/data/browser/pwa/pwa-office.sevyn"),
  'sevyn app install "/data/browser/pwa/pwa-office.sevyn"',
);
let b = store.parsePwaBundleReply(
  0,
  JSON.stringify({
    bundle: {
      id: "pwa-office",
      name: "Microsoft 365 Office",
      path: "/data/browser/pwa/pwa-office.sevyn",
      startUrl: "https://www.office.com/",
    },
  }),
);
assert.equal(b.ok, true);
assert.equal(b.bundle.path, "/data/browser/pwa/pwa-office.sevyn");
b = store.parsePwaBundleReply(1, JSON.stringify({ error: "unknown catalog key" }));
assert.equal(b.ok, false);
assert.equal(b.error, "unknown catalog key");
console.log("store-catalog checks passed");
// Shell components: kind/slot parse, canonical category, lock rejected.
r = store.parseCatalog(cat([{...base,id:"dock1",kind:"shell-component",slot:"dock",category:"Whatever"}]));
assert.equal(r.ok,true); assert.equal(r.catalog.apps[0].kind,"shell-component");
assert.equal(r.catalog.apps[0].slot,"dock"); assert.equal(r.catalog.apps[0].category,"Shell Components");
assert.equal(store.parseCatalog(cat([{...base,kind:"shell-component",slot:"lock"}])).ok,false);
assert.equal(store.parseCatalog(cat([{...base,kind:"shell-component"}])).ok,false);
assert.equal(store.parseCatalog(cat([{...base,slot:"dock"}])).ok,false);
assert.equal(store.SHELL_SLOTS.length,6);
