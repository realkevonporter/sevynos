// Tests for sign-bundle.mjs (signature v2).
//
// Run: node --test v2/app-build/test-sign-bundle.mjs
//
// Covers keygen (0600, no overwrite), sign -> verify, the tamper
// cases signature v2 exists to refuse (manifest edit, asset swap,
// added/removed file), v1 rejection, canonical-JSON parity details
// (number lexemes, key sorting, string escaping), and a cross-check
// against the compiled C loader: a bundle signed here must verify
// and install there, and a tampered one must be refused there too.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createPrivateKey, sign as cryptoSign } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { canonicalJSON, crc32, parseJSON } from "./sign-bundle.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SIGN = join(HERE, "sign-bundle.mjs");
const LOADER_DIR = join(HERE, "..", "loader");

function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

/* Minimal store-only zip writer for building test bundles. */
function writeBundle(path, manifestText, files) {
  const entries = [
    ["manifest.json", Buffer.from(manifestText, "utf8")],
    ...Object.entries(files).map(([name, data]) => [
      name,
      Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8"),
    ]),
  ];
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE((3 << 8) | 20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  writeFileSync(path, Buffer.concat([...chunks, ...central, eocd]));
}

function run(...args) {
  const p = spawnSync(process.execPath, [SIGN, ...args], {
    encoding: "utf8",
  });
  return { rc: p.status, out: p.stdout + p.stderr };
}

const HBC = Buffer.from("FAKE-HBC");
function demoManifest(extra = {}) {
  return JSON.stringify({
    id: "demo",
    name: "Demo",
    version: "1.0.0",
    entry: "app.hbc",
    color: "#3b82f6",
    glyph: "D",
    system: false,
    protected: false,
    permissions: [],
    bundleHash: sha256Hex(HBC),
    ...extra,
  });
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "sevyn-sign-test-"));
  const key = join(dir, "developer-key.json");
  const bundle = join(dir, "demo.sevyn");
  writeBundle(bundle, demoManifest(), {
    "app.hbc": HBC,
    "assets/icon.txt": "icon",
  });
  return { dir, key, bundle };
}

test("keygen creates a 0600 key and refuses to overwrite it", () => {
  const { key } = setup();
  const first = run("keygen", "--key", key);
  assert.equal(first.rc, 0, first.out);
  assert.match(first.out, /keyId=[0-9a-f]{16}/);
  assert.match(first.out, /back up this key/);
  assert.equal(statSync(key).mode & 0o777, 0o600);
  const doc = JSON.parse(readFileSync(key, "utf8"));
  assert.equal(doc.keyId, sha256Hex(Buffer.from(doc.publicKey, "base64")).slice(0, 16));
  const before = readFileSync(key, "utf8");
  const second = run("keygen", "--key", key);
  assert.notEqual(second.rc, 0);
  assert.match(second.out, /refusing to overwrite/);
  assert.equal(readFileSync(key, "utf8"), before);
});

test("sign then verify: self-signed, id and keyId reported", () => {
  const { key, bundle } = setup();
  run("keygen", "--key", key);
  const signed = run("sign", bundle, "--key", key);
  assert.equal(signed.rc, 0, signed.out);
  const verified = run("verify", bundle);
  assert.equal(verified.rc, 0, verified.out);
  assert.match(verified.out, /id=demo/);
  assert.match(verified.out, /signature=self-signed/);
  const keyId = /keyId=([0-9a-f]{16})/.exec(signed.out)[1];
  assert.match(verified.out, new RegExp(`keyId=${keyId}`));
  // Re-signing an already-signed bundle works (key rotation path).
  assert.equal(run("sign", bundle, "--key", key).rc, 0);
  assert.equal(run("verify", bundle).rc, 0);
});

test("sign --out leaves the original bundle unsigned", () => {
  const { dir, key, bundle } = setup();
  run("keygen", "--key", key);
  const out = join(dir, "demo-signed.sevyn");
  assert.equal(run("sign", bundle, "--key", key, "--out", out).rc, 0);
  assert.match(run("verify", bundle).out, /signature=none/);
  assert.match(run("verify", out).out, /signature=self-signed/);
});

test("unsigned bundle verifies as signature=none", () => {
  const { bundle } = setup();
  const verified = run("verify", bundle);
  assert.equal(verified.rc, 0, verified.out);
  assert.match(verified.out, /signature=none/);
});

test("tampering after signing is refused", () => {
  const { dir, key, bundle } = setup();
  run("keygen", "--key", key);
  run("sign", bundle, "--key", key);
  const signedManifest = execFileSync(
    "python3",
    [
      "-c",
      "import zipfile,sys;sys.stdout.write(" +
        "zipfile.ZipFile(sys.argv[1]).read('manifest.json').decode())",
      bundle,
    ],
    { encoding: "utf8" },
  );
  const files = { "app.hbc": HBC, "assets/icon.txt": "icon" };

  // Permission edit (the v1 hole): manifest bytes change, signature
  // no longer covers them.
  const perm = JSON.parse(signedManifest);
  perm.permissions = ["cli.exec"];
  const permPath = join(dir, "perm.sevyn");
  writeBundle(permPath, JSON.stringify(perm), files);
  const permResult = run("verify", permPath);
  assert.notEqual(permResult.rc, 0);
  assert.match(permResult.out, /signature verification failed/);

  // System claim added after signing.
  const sys = JSON.parse(signedManifest);
  sys.system = true;
  const sysPath = join(dir, "sys.sevyn");
  writeBundle(sysPath, JSON.stringify(sys), files);
  assert.match(run("verify", sysPath).out, /signature verification failed/);

  // Asset swap / added file / removed file.
  const swapPath = join(dir, "swap.sevyn");
  writeBundle(swapPath, signedManifest, {
    "app.hbc": HBC,
    "assets/icon.txt": "evil",
  });
  assert.match(run("verify", swapPath).out, /does not match bundle contents/);
  const addPath = join(dir, "add.sevyn");
  writeBundle(addPath, signedManifest, {
    ...files,
    "assets/extra.txt": "extra",
  });
  assert.match(run("verify", addPath).out, /does not match bundle contents/);
  const removePath = join(dir, "remove.sevyn");
  writeBundle(removePath, signedManifest, { "app.hbc": HBC });
  assert.match(run("verify", removePath).out, /does not match bundle contents/);
});

test("v1 signature is rejected with the re-sign error", () => {
  const { dir, key, bundle } = setup();
  run("keygen", "--key", key);
  const doc = JSON.parse(readFileSync(key, "utf8"));
  const privateKey = createPrivateKey({
    key: Buffer.from(doc.privateKey, "base64"),
    format: "der",
    type: "pkcs8",
  });
  const manifest = JSON.parse(demoManifest());
  const v1Input = Buffer.from(`sevyn-bundle-v1\ndemo\n1.0.0\n${manifest.bundleHash}\n`);
  manifest.signature = {
    algorithm: "ed25519",
    keyId: doc.keyId,
    publicKey: doc.publicKey,
    value: cryptoSign(null, v1Input, privateKey).toString("base64"),
  };
  const v1Path = join(dir, "v1.sevyn");
  writeBundle(v1Path, JSON.stringify(manifest), {
    "app.hbc": HBC,
    "assets/icon.txt": "icon",
  });
  const result = run("verify", v1Path);
  assert.notEqual(result.rc, 0);
  assert.match(result.out, /signature version 1 no longer accepted/);
  // And re-signing it upgrades it to v2.
  assert.equal(run("sign", v1Path, "--key", key).rc, 0);
  assert.equal(run("verify", v1Path).rc, 0);
  void bundle;
});

test("sign refuses a bundle whose bundleHash does not match app.hbc", () => {
  const { dir, key } = setup();
  run("keygen", "--key", key);
  const bad = join(dir, "bad.sevyn");
  writeBundle(bad, demoManifest({ bundleHash: "0".repeat(64) }), {
    "app.hbc": HBC,
  });
  const result = run("sign", bad, "--key", key);
  assert.notEqual(result.rc, 0);
  assert.match(result.out, /bundleHash mismatch/);
});

test("canonical JSON: sorted keys, verbatim numbers, string escaping", () => {
  const doc = parseJSON(
    '{"b":1.0,"a":[true,null,"x\\ny","\\u00e9",123456789012345678901234567890,1e2,-0.5],"signature":{"z":1},"A":{"d":4,"c":3}}',
  );
  assert.equal(
    canonicalJSON(doc, "signature"),
    '{"A":{"c":3,"d":4},"a":[true,null,"x\\ny","é",' +
      '123456789012345678901234567890,1e2,-0.5],"b":1.0}',
  );
  // Duplicate keys are an error, like the C parser.
  assert.throws(() => parseJSON('{"a":1,"a":2}'), /duplicate object key/);
});

test("cross-check: the compiled C loader accepts our signatures", (t) => {
  const { dir, key, bundle } = setup();
  try {
    execFileSync("gcc", ["--version"], { stdio: "ignore" });
  } catch {
    t.skip("gcc not available");
    return;
  }
  const loader = join(dir, "sevyn-loader");
  execFileSync("gcc", [
    "-O2",
    "-Wall",
    "-Wextra",
    "-o",
    loader,
    join(LOADER_DIR, "sevyn-loader.c"),
    join(LOADER_DIR, "json.c"),
    join(LOADER_DIR, "verify.c"),
    "-lcrypto",
  ]);
  const env = { ...process.env };
  for (const [name, sub] of [
    ["SEVYN_APPS_DIR", "apps"],
    ["SEVYN_PRISTINE_DIR", "pristine"],
    ["SEVYN_TRUSTED_KEYS_DIR", "trusted"],
    ["SEVYN_RUN_DIR", "run"],
    ["SEVYN_NATIVE_BIN_DIR", "bin"],
  ]) {
    mkdirSync(join(dir, sub));
    env[name] = join(dir, sub);
  }
  const loaderRun = (...args) => {
    const p = spawnSync(loader, args, { encoding: "utf8", env });
    return { rc: p.status, out: p.stdout + p.stderr };
  };

  // A manifest with number lexemes and unicode the canonicalizers
  // must agree on byte-for-byte (1.0, a big integer, an é glyph).
  const tricky = join(dir, "tricky.sevyn");
  const manifestText =
    `{"id":"demo","name":"Démo","version":"1.0.0","build":3,` +
    `"entry":"app.hbc","color":"#3b82f6","glyph":"é","system":false,` +
    `"protected":false,"permissions":[],"bundleHash":"${sha256Hex(HBC)}",` +
    `"window":{"w":1.0,"big":123456789012345678901234567890}}`;
  writeBundle(tricky, manifestText, {
    "app.hbc": HBC,
    "assets/icon.txt": "icon",
  });
  run("keygen", "--key", key);
  assert.equal(run("sign", tricky, "--key", key).rc, 0);
  const verified = loaderRun("verify", tricky);
  assert.equal(verified.rc, 0, verified.out);
  assert.match(verified.out, /signature=self-signed/);
  const installed = loaderRun("install", tricky);
  assert.equal(installed.rc, 0, installed.out);
  assert.ok(existsSync(join(dir, "apps", "demo", "app.hbc")));

  // Key continuity across the boundary: an unsigned replacement of
  // the signed install is refused by the loader.
  const unsigned = loaderRun("install", bundle);
  assert.equal(unsigned.rc, 3, unsigned.out);
  assert.match(unsigned.out, /key continuity/);

  // A tampered asset is refused by the loader too.
  const tampered = join(dir, "tampered.sevyn");
  const signedManifestText = (() => {
    const p = spawnSync(
      "python3",
      [
        "-c",
        "import zipfile,sys;sys.stdout.write(zipfile.ZipFile(sys.argv[1]).read('manifest.json').decode())",
        tricky,
      ],
      { encoding: "utf8" },
    );
    return p.stdout;
  })();
  writeBundle(tampered, signedManifestText, {
    "app.hbc": HBC,
    "assets/icon.txt": "evil",
  });
  const refused = loaderRun("verify", tampered);
  assert.equal(refused.rc, 2, refused.out);
  assert.match(refused.out, /does not match bundle contents/);
});
