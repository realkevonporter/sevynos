"use strict";
// Unit tests for the Store download flow (v2/apps/src/store-download.ts).
//
// The module is bundled with esbuild (zero new deps) into a temp
// CommonJS file and driven with node:assert — the same pattern as
// solitaire-test.js. The download -> verify flow runs against fake
// execs; the real verbs are covered by the app e2e Store checks.
//
// Run: node test/store-download-test.js   (from v2/apps, after install)
const assert = require("node:assert/strict");
const esbuild = require("esbuild");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let passed = 0;
function check(name, fn) {
  const out = fn();
  if (out && typeof out.then === "function")
    return out.then(() => {
      passed++;
      console.log("ok - " + name);
    });
  passed++;
  console.log("ok - " + name);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-store-download-test-"));
const entry = path.join(tmpDir, "entry.mjs");
const bundle = path.join(tmpDir, "bundle.cjs");
fs.writeFileSync(
  entry,
  "export * as dl from " +
    JSON.stringify(path.join(__dirname, "..", "src", "store-download.ts")) +
    ";\n",
);

esbuild.buildSync({
  entryPoints: [entry],
  bundle: true,
  format: "cjs",
  platform: "node",
  outfile: bundle,
  logLevel: "silent",
});
const { dl } = require(bundle);

const CATALOG_URL = "https://store.sevynOS.org/catalog.json";
const SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

check("catalogOrigin strips the catalog path", () => {
  assert.equal(dl.catalogOrigin(CATALOG_URL), "https://store.sevynOS.org");
  assert.equal(
    dl.catalogOrigin("http://store.sevynOS.org/catalog.json"),
    "http://store.sevynOS.org",
  );
  assert.equal(
    dl.catalogOrigin("https://store.sevynOS.org"),
    "https://store.sevynOS.org",
  );
});

check("resolveCatalogUrl resolves bundle and icon paths", () => {
  assert.equal(
    dl.resolveCatalogUrl(CATALOG_URL, "/bundles/solitaire.sevyn"),
    "https://store.sevynOS.org/bundles/solitaire.sevyn",
  );
  assert.equal(
    dl.resolveCatalogUrl(CATALOG_URL, "/icons/solitaire.png"),
    "https://store.sevynOS.org/icons/solitaire.png",
  );
  assert.equal(
    dl.resolveCatalogUrl(CATALOG_URL, "bundles/solitaire.sevyn"),
    "https://store.sevynOS.org/bundles/solitaire.sevyn",
  );
  assert.equal(
    dl.resolveCatalogUrl(CATALOG_URL, "https://cdn.example.com/s.sevyn"),
    "https://cdn.example.com/s.sevyn",
  );
  assert.equal(
    dl.resolveCatalogUrl(CATALOG_URL, "http://cdn.example.com/s.sevyn"),
    "http://cdn.example.com/s.sevyn",
  );
  assert.equal(dl.resolveCatalogUrl(CATALOG_URL, ""), "");
});

check("isSafeAppId admits registry ids, rejects injection", () => {
  assert.equal(dl.isSafeAppId("solitaire"), true);
  assert.equal(dl.isSafeAppId("music-mini-player"), true);
  assert.equal(dl.isSafeAppId("app_2"), true);
  assert.equal(dl.isSafeAppId(""), false);
  assert.equal(dl.isSafeAppId("my app"), false);
  assert.equal(dl.isSafeAppId("a/b"), false);
  assert.equal(dl.isSafeAppId("a;b rm"), false);
  assert.equal(dl.isSafeAppId('a"b'), false);
  assert.equal(dl.isSafeAppId(".."), false);
});

check("downloadPath and iconCachePath", () => {
  assert.equal(dl.downloadPath("solitaire"), "/data/store-downloads/solitaire.sevyn");
  assert.equal(dl.iconCachePath("solitaire"), "/data/store-icons/solitaire.png");
});

check("downloadCommand quotes url and path", () => {
  assert.equal(
    dl.downloadCommand(
      "https://store.sevynOS.org/bundles/solitaire.sevyn",
      "/data/store-downloads/solitaire.sevyn",
    ),
    'sevyn net download --method GET "https://store.sevynOS.org/bundles/solitaire.sevyn" --out "/data/store-downloads/solitaire.sevyn"',
  );
});

check("parseDownloadReceipt parses the verb receipt", () => {
  const good = dl.parseDownloadReceipt(
    "ok bytes=180733 sha256=" + SHA + " path=/data/store-downloads/solitaire.sevyn\n",
  );
  assert.equal(good.ok, true);
  assert.equal(good.receipt.bytes, 180733);
  assert.equal(good.receipt.sha256, SHA);
  assert.equal(good.receipt.path, "/data/store-downloads/solitaire.sevyn");
  assert.equal(dl.parseDownloadReceipt("").ok, false);
  assert.equal(dl.parseDownloadReceipt("ok bytes=12\n").ok, false);
  assert.equal(dl.parseDownloadReceipt("ok bytes=12 sha256=zzz path=/x.sevyn").ok, false);
});

check(
  "installSource: catalog bundle downloads, pristine is empty-bundle fallback",
  () => {
    // The update bug: Music installed at the image-age 1.0.0, the
    // catalog carrying 2.1.1 with a bundle, and a pristine
    // music.sevyn on the device. Update/Get must download the
    // catalog bundle — preferring pristine reinstalled 1.0.0 forever.
    const musicCatalog = {
      id: "music",
      version: "2.1.1",
      bundle: "/bundles/music.sevyn",
    };
    assert.equal(dl.installSource(musicCatalog, true), "download");
    assert.equal(dl.installSource(musicCatalog, false), "download");
    // Same for a stock app with no pristine copy and for Calls.
    assert.equal(dl.installSource({ bundle: "/bundles/calls.sevyn" }, true), "download");
    // Pristine only when the catalog entry has no bundle to fetch.
    assert.equal(dl.installSource({ bundle: "" }, true), "pristine");
    // Neither source: genuinely unavailable.
    assert.equal(dl.installSource({ bundle: "" }, false), "unavailable");
  },
);

check("updateAvailable is build-aware (version, build)", () => {
  const u = dl.updateAvailable;
  // Build-only republish is an update (Tokrah 1.0.3 b16 -> b22 trap).
  assert.equal(u({ version: "1.0.3", build: 22 }, { version: "1.0.3", build: 16 }), true);
  assert.equal(
    u({ version: "1.0.3", build: 22 }, { version: "1.0.3", build: 22 }),
    false,
  );
  // Bootstrap: installed bundle predates build field, catalog has one.
  assert.equal(u({ version: "1.0.2", build: 2 }, { version: "1.0.0" }), true);
  assert.equal(u({ version: "1.0.2", build: 2 }, { version: "1.0.2" }), true);
  // Version dominates build both ways; no downgrade offered.
  assert.equal(u({ version: "2.0.0", build: 1 }, { version: "1.9.9", build: 99 }), true);
  assert.equal(u({ version: "1.0.0", build: 99 }, { version: "1.0.1", build: 1 }), false);
  // No build anywhere: old behaviour.
  assert.equal(u({ version: "1.0.1" }, { version: "1.0.0" }), true);
  assert.equal(u({ version: "1.0.0" }, { version: "1.0.0" }), false);
  assert.equal(u({ version: "1.0.0", build: 5 }, undefined), false);
});

check("readCachedIconIds parses the files list", () => {
  const exec = () => ({
    code: 0,
    out: "d subdir\nf solitaire.png\nf notes.png\nf readme.txt\n",
  });
  const ids = dl.readCachedIconIds(exec);
  assert.deepEqual([...ids].sort(), ["notes", "solitaire"]);
  assert.deepEqual(
    [...dl.readCachedIconIds(() => ({ code: 1, out: "error: no such dir\n" }))],
    [],
  );
});

// Fake execs for the download -> verify flow. The download receipt
// carries the real live bundle's shape (bytes + sha256 of the
// published solitaire.sevyn); verify answers the loader's fields.
const SOLITAIRE = {
  id: "solitaire",
  name: "Solitaire",
  bundle: "/bundles/solitaire.sevyn",
};
function fakeExecs(opts = {}) {
  const calls = [];
  const execAsync = async (cmdline) => {
    calls.push(cmdline);
    if (opts.downloadCode !== undefined)
      return { code: opts.downloadCode, out: opts.downloadOut || "" };
    return {
      code: 0,
      out:
        "ok bytes=180733 sha256=" + SHA + " path=/data/store-downloads/solitaire.sevyn\n",
    };
  };
  const execSync = (cmdline) => {
    calls.push(cmdline);
    if (opts.verifyCode !== undefined)
      return { code: opts.verifyCode, out: opts.verifyOut || "" };
    return {
      code: 0,
      out:
        "id=solitaire\nname=Solitaire\nversion=1.0.0\nsystem=0\n" +
        "signature=none\npermissions=\n",
    };
  };
  return { calls, execAsync, execSync };
}

(async () => {
  await check("downloadAndVerify: download then verify opens the dialog", async () => {
    const { calls, execAsync, execSync } = fakeExecs();
    const result = await dl.downloadAndVerify(
      execAsync,
      execSync,
      CATALOG_URL,
      SOLITAIRE,
    );
    assert.equal(result.ok, true);
    assert.equal(result.path, "/data/store-downloads/solitaire.sevyn");
    assert.equal(result.info.id, "solitaire");
    assert.equal(result.info.name, "Solitaire");
    assert.deepEqual(calls, [
      'sevyn net download --method GET "https://store.sevynOS.org/bundles/solitaire.sevyn" --out "/data/store-downloads/solitaire.sevyn"',
      'sevyn app verify "/data/store-downloads/solitaire.sevyn"',
    ]);
  });

  await check("downloadAndVerify: download failure surfaces the reason", async () => {
    const { execAsync, execSync } = fakeExecs({
      downloadCode: 1,
      downloadOut: "error: net download: cannot connect to store.sevynOS.org:443\n",
    });
    const result = await dl.downloadAndVerify(
      execAsync,
      execSync,
      CATALOG_URL,
      SOLITAIRE,
    );
    assert.equal(result.ok, false);
    assert.ok(result.error.includes("cannot connect"), result.error);
  });

  await check("downloadAndVerify: bad receipt is a failure", async () => {
    const { execAsync, execSync } = fakeExecs({
      downloadCode: 0,
      downloadOut: "ok bytes=12\n",
    });
    const result = await dl.downloadAndVerify(
      execAsync,
      execSync,
      CATALOG_URL,
      SOLITAIRE,
    );
    assert.equal(result.ok, false);
    assert.ok(result.error.includes("net download"), result.error);
  });

  await check("downloadAndVerify: receipt to the wrong path is a failure", async () => {
    const { execAsync, execSync } = fakeExecs();
    const wrappedAsync = async (cmdline) => {
      const r = await execAsync(cmdline);
      return {
        code: 0,
        out:
          "ok bytes=180733 sha256=" + SHA + " path=/data/store-downloads/other.sevyn\n",
      };
    };
    const result = await dl.downloadAndVerify(
      wrappedAsync,
      execSync,
      CATALOG_URL,
      SOLITAIRE,
    );
    assert.equal(result.ok, false);
    assert.ok(result.error.includes("unexpected place"), result.error);
  });

  await check(
    "downloadAndVerify: verify failure surfaces the loader reason",
    async () => {
      const { execAsync, execSync } = fakeExecs({
        verifyCode: 2,
        verifyOut: "error=bad bundle: manifest missing\n",
      });
      const result = await dl.downloadAndVerify(
        execAsync,
        execSync,
        CATALOG_URL,
        SOLITAIRE,
      );
      assert.equal(result.ok, false);
      assert.ok(result.error.includes("bad bundle"), result.error);
    },
  );

  await check("downloadAndVerify: wrong bundle id is a failure", async () => {
    const { execAsync, execSync } = fakeExecs({
      verifyCode: 0,
      verifyOut:
        "id=notes\nname=Notes\nversion=1.0.0\nsystem=0\nsignature=none\npermissions=\n",
    });
    const result = await dl.downloadAndVerify(
      execAsync,
      execSync,
      CATALOG_URL,
      SOLITAIRE,
    );
    assert.equal(result.ok, false);
    assert.ok(result.error.includes("not Solitaire"), result.error);
  });

  await check("downloadAndVerify: unsafe id and empty bundle never exec", async () => {
    const { calls, execAsync, execSync } = fakeExecs();
    const bad = await dl.downloadAndVerify(execAsync, execSync, CATALOG_URL, {
      id: "a; rm -rf /",
      name: "Bad",
      bundle: "/bundles/bad.sevyn",
    });
    assert.equal(bad.ok, false);
    const empty = await dl.downloadAndVerify(execAsync, execSync, CATALOG_URL, {
      id: "empty",
      name: "Empty",
      bundle: "",
    });
    assert.equal(empty.ok, false);
    assert.deepEqual(calls, []);
  });

  await check(
    "update: installed Music 1.0.0 downloads catalog 2.1.1, not pristine",
    async () => {
      // Installed 1.0.0 (image-age) + catalog 2.1.1 + pristine on
      // device: the source decision is download, and the flow
      // fetches and verifies the catalog bundle at 2.1.1 — the
      // pristine path is never touched.
      const app = { id: "music", name: "Music", bundle: "/bundles/music.sevyn" };
      assert.equal(dl.installSource(app, true), "download");
      const calls = [];
      const execAsync = async (cmdline) => {
        calls.push(cmdline);
        return {
          code: 0,
          out:
            "ok bytes=546082 sha256=" + SHA + " path=/data/store-downloads/music.sevyn\n",
        };
      };
      const execSync = (cmdline) => {
        calls.push(cmdline);
        return {
          code: 0,
          out:
            "id=music\nname=Music\nversion=2.1.1\nsystem=0\n" +
            "signature=none\npermissions=cli.exec,status.read\n",
        };
      };
      const result = await dl.downloadAndVerify(execAsync, execSync, CATALOG_URL, app);
      assert.equal(result.ok, true);
      assert.equal(result.info.version, "2.1.1");
      assert.deepEqual(calls, [
        'sevyn net download --method GET "https://store.sevynOS.org/bundles/music.sevyn" --out "/data/store-downloads/music.sevyn"',
        'sevyn app verify "/data/store-downloads/music.sevyn"',
      ]);
      assert.ok(!calls.some((c) => c.includes("pristine")), calls.join("\n"));
    },
  );

  console.log(`\n${passed} store-download checks passed`);
})();
