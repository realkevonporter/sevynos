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
console.log("store-catalog checks passed");
