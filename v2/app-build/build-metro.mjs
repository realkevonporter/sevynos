// SevynOS — bundle a user app entry with Metro against the real
// react-native 0.88.1 package (B0/W4) and write the output JS.
// Usage:
//   node build-metro.mjs --src <app-dir> --out <app.js>
//                        [--toolchain <dir>] [--vendor <dir>]
//                        [--renderer <reconciler|fabric>]
// NOTE: use stock `metro`, not @expo/metro — the Expo config's
// transform worker emits packed source maps that only the @expo/metro
// serializer understands (stock Metro throws on them); user apps use
// the standard RN toolchain (@react-native/metro-config).
// The toolchain dir holds metro.config.js + babel.config.js + env.js
// + stubs/ + rn/ + node_modules/ (metro, @react-native/metro-config,
// @react-native/babel-preset, the RN runtime deps). The vendored
// react-native package resolves via SEVYN_RN_VENDOR, or the staged
// <toolchain>/vendor/react-native-0.88, or the repo layout
// <toolchain>/../rn/vendor/react-native-0.88 (see metro.config.js).
// Exit 0 on success (prints the output path). Any failure exits 1
// with a clear "metro: ..." error line.
import { createRequire } from "module";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const getArg = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};

function fail(msg) {
  console.error("metro: " + msg);
  process.exit(1);
}

const srcDir = getArg("--src", "");
if (!srcDir) fail("usage: build-metro.mjs --src <dir> --out <app.js>");
const srcAbs = resolve(srcDir);
if (!existsSync(srcAbs) || !statSync(srcAbs).isDirectory())
  fail(`source dir not found: ${srcDir}`);
const entryName = ["index.tsx", "index.ts", "index.js"].find((f) =>
  existsSync(join(srcAbs, f)),
);
if (!entryName) fail(`no index.tsx / index.ts / index.js in ${srcDir}`);
const entry = join(srcAbs, entryName);

const out = getArg("--out", "");
if (!out) fail("usage: build-metro.mjs --src <dir> --out <app.js>");
const outAbs = resolve(out);

const toolchain = resolve(getArg("--toolchain", process.env.SEVYN_TOOLCHAIN || HERE));
const vendor = getArg("--vendor", process.env.SEVYN_RN_VENDOR || "");
const configPath = join(toolchain, "metro.config.js");
for (const [label, p] of [
  ["metro.config.js", configPath],
  ["babel.config.js", join(toolchain, "babel.config.js")],
  ["env.js", join(toolchain, "env.js")],
  ["metro", join(toolchain, "node_modules", "metro", "package.json")],
]) {
  if (!existsSync(p)) fail(`toolchain incomplete: ${label} not found at ${p}`);
}

process.env.SEVYN_APP_SRC = srcAbs;
process.env.SEVYN_TOOLCHAIN = toolchain;
if (vendor) process.env.SEVYN_RN_VENDOR = resolve(vendor);
// B1b: the renderer (reconciler default, fabric opt-in). metro.config.js
// reads it to decide whether the real RendererProxy / ReactFabric /
// component implementations are bundled (fabric) or the v2-reconciler
// adapters + stub renderer proxy are substituted (reconciler).
const renderer = getArg("--renderer", process.env.SEVYN_RENDERER || "reconciler");
if (renderer !== "reconciler" && renderer !== "fabric")
  fail(`--renderer must be reconciler or fabric (got '${renderer}')`);
process.env.SEVYN_RENDERER = renderer;

const requireToolchain = createRequire(join(toolchain, "package.json"));
let Metro;
let config;
try {
  Metro = requireToolchain("metro");
} catch (e) {
  fail(`cannot load metro from ${toolchain}/node_modules: ${e.message}`);
}
try {
  config = requireToolchain(configPath);
} catch (e) {
  fail(`cannot load ${configPath}: ${e.message}`);
}

const t0 = Date.now();
try {
  await Metro.runBuild(config, {
    entry,
    out: outAbs,
    // Platform 'ios', not a custom 'sevyn': native packages ship
    // .ios/.android files with no .native fallback, so a custom
    // platform fails to resolve them (same reason as Tokrah's
    // build-tokrah.mjs). The shim is selected by module NAME, not by
    // file extension.
    platform: "ios",
    // dev:false is REQUIRED, not cosmetic: production React is what
    // the host wants (no process global in Hermes).
    dev: false,
    minify: false,
    sourceMap: false,
  });
} catch (e) {
  fail(`Metro bundling failed: ${e.message}`);
}
// Null-dependency guard (GF65 dark games, 2026-12-27): an import
// that resolves to a file outside every watchFolder is not in
// Metro's dependency graph, so the serializer emits a null id in
// that module's dependency map and metroRequire(null) throws
// "Cannot find module" at runtime — inside whatever try/catch
// first touches the import, far from the cause. Metro reports
// success, so scan the emitted bundle: a dependency map is
// `},<moduleId>,[<id|null>,...]);` at the end of each __d call.
// Any null there fails the build loudly instead of shipping a
// bundle that dies on the device.
{
  const bundle = readFileSync(outAbs, "utf8");
  const bad = [];
  for (const m of bundle.matchAll(
    /\},(\d+),\[((?:\d+|null)(?:,(?:\d+|null))*)\]\);/g,
  )) {
    if (m[2].split(",").includes("null")) bad.push(m[1]);
  }
  if (bad.length > 0) {
    fail(
      `bundle has null Metro dependency id(s) in module(s) ${bad.join(", ")} ` +
        `— an import resolved outside the watchFolders and would throw ` +
        `"Cannot find module" at runtime; widen watchFolders in metro.config.js`,
    );
  }
}
console.log(`bundled ${entry} -> ${outAbs} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
