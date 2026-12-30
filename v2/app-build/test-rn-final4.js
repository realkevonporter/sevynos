"use strict";
// RN final-4 conformance: NativeModules truthful enumeration,
// Networking blob req/resp + early headers, Platform identity,
// TurboModuleRegistry semantics, BlobModule store. Both copies.
const assert = require("assert");
let n = 0;
const ok = (c, m) => {
  assert(c, m);
  n++;
};
async function main() {
  for (const base of ["./stubs/", "../tokrah/shim/"]) {
    const core = require(base + "rn-core.js");
    const registry = require(base + "stub-turbo-module-registry.js");
    const NativeModules = require(base + "stub-native-module.js").default;
    const inv = require(base + "rn-inventory.js");
    ok(
      Object.values(inv.RN_EXPORTS).every((v) => v.status === "real"),
      "all exports real",
    );
    // NativeModules
    ok("Networking" in NativeModules && !("NoSuchXYZ" in NativeModules), "has truthful");
    ok(Object.keys(NativeModules).includes("BlobModule"), "ownKeys specials");
    ok(
      NativeModules.Networking === registry.get("Networking") ||
        !!NativeModules.Networking.sendRequest,
      "specials agree",
    );
    ok(
      Object.getOwnPropertyDescriptor(NativeModules, "NoSuchXYZ") === undefined,
      "descriptor truthful",
    );
    ok(
      NativeModules.NoSuchXYZ === undefined,
      "unknown module undefined (feature detection)",
    );
    // Blob store
    const blob = registry.get("BlobModule");
    ok(
      blob && blob.getConstants().BLOB_URI_SCHEME === "sevyn-blob",
      "BlobModule available",
    );
    blob.createFromParts([{ type: "string", data: "hé" }], "final4-a");
    ok(
      core.blobBytes({ blobId: "final4-a", offset: 1, size: 2 }).length === 2,
      "blob slice",
    );
    const fr = registry.getEnforcing("FileReaderModule");
    ok(
      (await fr.readAsText({ blobId: "final4-a", offset: 0, size: 3 })) === "hé",
      "FileReader blobId",
    );
    blob.release("final4-a");
    ok(core.blobBytes({ blobId: "final4-a" }) === null, "release frees");
    // Networking blob response + request body via fake XHR
    const events = [];
    core.Networking.addListener("didReceiveNetworkResponse", (a) =>
      events.push(["headers", a]),
    );
    core.Networking.addListener("didReceiveNetworkData", (a) => events.push(["data", a]));
    core.Networking.addListener("didCompleteNetworkResponse", (a) =>
      events.push(["done", a]),
    );
    globalThis.XMLHttpRequest = class {
      open(m, u) {
        this.method = m;
        this.url = u;
      }
      setRequestHeader() {}
      getAllResponseHeaders() {
        return "content-type: text/plain\r\n";
      }
      getSetCookie() {
        return [];
      }
      send(body) {
        this.sentBody = body;
        this.status = 200;
        this.responseURL = this.url;
        this.readyState = 2;
        if (this.onreadystatechange) this.onreadystatechange();
        this.response = new Uint8Array([104, 105]).buffer;
        if (this.onload) this.onload();
      }
    };
    const ref = core.registerBlob(new Uint8Array([1, 2, 3]), "application/octet-stream");
    await new Promise((resolve) => {
      core.Networking.sendRequest(
        "POST",
        null,
        "https://example.test/x",
        {},
        { blob: ref },
        "blob",
        false,
        0,
        () => {},
        true,
      );
      setTimeout(resolve, 20);
    });
    const dataEv = events.find((e) => e[0] === "data");
    ok(
      dataEv && dataEv[1][1].size === 2 && core.blobBytes(dataEv[1][1])[0] === 104,
      "blob response stored",
    );
    ok(
      events.filter((e) => e[0] === "headers").length === 1,
      "headers emitted once (early)",
    );
    delete globalThis.XMLHttpRequest;
    // TurboModuleRegistry semantics
    ok(registry.get("UnclassifiedXYZ") === null, "get unclassified null");
    assert.throws(() => registry.getEnforcing("UnclassifiedXYZ"), /unclassified/);
    n++;
    assert.throws(() => registry.getEnforcing("CPUTimeCxx"), /loud-unsupported/);
    n++;
  }
  console.log("test-rn-final4: " + n + " checks passed");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
