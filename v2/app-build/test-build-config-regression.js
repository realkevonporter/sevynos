"use strict";
// Regression guard for the 2026-12-22 Public build failures:
// 1. esbuild platform:"neutral" ignores package.json "main", so the
//    bare @expo/vector-icons package-dir alias failed to resolve in
//    every neutral-platform builder. Each must set mainFields.
// 2. The x86 Fabric cache restore-key prefix "sevyn-fabric-" also
//    matched the emulator's arm64 cache, restoring aarch64
//    libfabric.a into x86 builds. Cache keys must be arch-namespaced
//    and no restore-key may be the bare shared prefix.
// Run: node v2/app-build/test-build-config-regression.js
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..", "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

for (const builder of [
  "v2/app-build/build-user-app.mjs",
  "v2/apps/build-app.mjs",
  "v2/shell/build-shell.mjs",
]) {
  const src = read(builder);
  assert.match(src, /platform: "neutral"/, builder);
  assert.match(
    src,
    /mainFields: \["main", "module"\]/,
    `${builder} must set mainFields so bare @expo/vector-icons resolves`,
  );
  assert.match(src, /"@expo\/vector-icons":/, builder);
}

const workflows = fs
  .readdirSync(path.join(root, ".github/workflows"))
  .filter((f) => f.endsWith(".yml"));
let sawX86 = 0;
let sawArm = 0;
for (const wf of workflows) {
  const src = read(path.join(".github/workflows", wf));
  for (const line of src.split("\n")) {
    const trimmed = line.trim();
    assert.notEqual(
      trimmed,
      "sevyn-fabric-",
      `${wf}: bare sevyn-fabric- restore-key matches arm64 cache`,
    );
    assert.ok(
      !/key: sevyn-fabric-\$\{\{/.test(line),
      `${wf}: fabric cache key must be arch-namespaced: ${trimmed}`,
    );
    if (trimmed.startsWith("key: sevyn-fabric-x86_64-")) sawX86++;
    if (trimmed.startsWith("key: sevyn-fabric-arm64-")) sawArm++;
  }
}
assert.ok(sawX86 >= 7, `expected >=7 x86_64 fabric cache keys, got ${sawX86}`);
assert.ok(sawArm >= 1, "expected arm64 fabric cache key");

const fabric = read("v2/rn/host/build-fabric.sh");
assert.match(fabric, /arch=\$\{HOST_ARCH\}/, "fabric marker must stamp arch");
assert.match(
  fabric,
  /dropping wrong-arch fabric build dirs/,
  "fabric build must drop wrong-arch cached build dirs",
);

// 3. GF65 dark games (2026-12-27): Underground/Hero import
// ../game-world, outside their Metro SRC_DIR. Without the parent
// in watchFolders Metro emitted a null dependency id and the
// bundle threw "Cannot find module" at runtime. The parent must
// be watched and build-metro must fail on a null dependency id.
const metroConfig = read("v2/app-build/metro.config.js");
assert.match(
  metroConfig,
  /config\.watchFolders = \[SRC_DIR, path\.dirname\(SRC_DIR\), TOOLCHAIN, VENDOR\]/,
  "metro.config.js must watch the app source parent (../game-world)",
);
const buildMetro = read("v2/app-build/build-metro.mjs");
assert.match(
  buildMetro,
  /null Metro dependency id/,
  "build-metro.mjs must fail the build on a null dependency id",
);

console.log("build-config regression: ok");
