// SevynOS — build a user app source dir into a .sevyn bundle.
//
// The missing step between "write an app" and "run an app": a bundler
// turns the entry (TSX/JS + react + the Sevyn renderer) into one JS
// file, hermesc compiles it to Hermes bytecode, and the script writes
// the .sevyn zip (manifest.json + app.hbc + assets/) the loader
// installs. Mirrors v2/apps/build-app.mjs (same esbuild options, same
// Hermes-safe __copyProps rewrite, same hermesc invocation) with a user
// entry instead of the stock entries.
//
// Two bundlers (B0/W4 — `--bundler`, default esbuild):
//   esbuild — the Phase 1 bridge path: bundles against the v1 RN shim
//     (react-native.js next to this script). Fast, and the fallback
//     while the real package is not staged.
//   metro — the real React Native 0.88 path: Metro (with the RN babel
//     preset) bundles the entry against the vendored react-native
//     package, host components resolving to the shim's implementations
//     via the rn/ adapters (see metro.config.js). The entry is written
//     the way any React Native developer writes it.
//
// Input — a source dir with:
//   manifest.json  {id, name, version, color, glyph,
//                   permissions?, singleInstance?}
//   index.tsx (or index.ts / index.js) — the entry; must call render().
//   assets/ (optional) — copied verbatim into the bundle's assets/.
// Imports available to the entry: react, react-native (the v1 shim:
// View/Text/Image/Pressable/ScrollView/TextInput + the RN API surface
// it implements — see react-native.js next to this script),
// sevyn-renderer, sevyn-host (View/Text/Image/Pressable/ScrollView/
// TextInput string constants), plus the P1-B stub set (stubs/ next to
// this script): react-native-reanimated, react-native-gesture-handler,
// react-native-safe-area-context, react-native-screens,
// @expo/vector-icons — file copies of the Tokrah stubs. Gesture,
// safe-area and screens are byte-identical to Tokrah's (nav slice:
// real recognisers, host safe-area metrics, freeze/detents);
// reanimated + bottom-sheet are byte-identical too (real slice:
// host-frame animations, native-apply styles, spring sheet + pan).
// No typecheck on-device: esbuild strips types without checking.
//
// Validation mirrors the loader's manifest rules
// (v2/loader/sevyn-loader.c parse_manifest) so a built bundle always
// installs. User builds are NEVER system/protected apps: a manifest
// claiming system:true or protected:true is refused here (the loader
// would refuse the install anyway — fail early, with a clear error).
// User builds are unsigned; the loader installs unsigned normal apps
// but refuses unsigned shell components (kind shell-component needs
// a signature — `sevyn shell component apply` builds + signs).
//
// Usage:
//   node build-user-app.mjs --src <dir> [--out <bundle.sevyn>]
//                           [--toolchain <dir>] [--hermesc <path>]
//                           [--bundler <esbuild|metro>]
//   --out may also name an existing directory: the bundle is written
//   inside it as <id>.sevyn.
//   --toolchain: dir holding hermesc + node_modules/ (esbuild, react,
//     react-reconciler) + renderer/ (sevyn-renderer.js + siblings) +
//     host.ts + react-native.js (the RN shim). Default: the script's
//     own directory (on-device layout: /usr/share/sevyn/app-build/).
//     The P1-B stub set lives in stubs/ next to the script; a missing
//     stub file fails the build loudly here instead of at app load.
//     --hermesc overrides the hermesc path (also SEVYN_HERMESC).
//   --bundler (also SEVYN_BUNDLER, default esbuild): esbuild bundles
//     against the shim; metro bundles against the vendored real
//     react-native via build-metro.mjs (same directory) and needs the
//     vendor tree — <toolchain>/vendor/react-native-0.88, or
//     SEVYN_RN_VENDOR, or <toolchain>/../rn/vendor/react-native-0.88
//     (same order as metro.config.js resolveVendor, which is the
//     source of truth).
//
// Exit 0 on success (prints the output path + id + version). Any
// failure exits 1 with a clear "build: ..." error line.

import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { deflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  statSync,
  lstatSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const getArg = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};

function fail(msg) {
  console.error("build: " + msg);
  process.exit(1);
}

const KNOWN_PERMISSIONS = new Set([
  "status.read",
  "cli.exec",
  "camera",
  "microphone",
  "browser",
  "notifications",
]);

// --- manifest validation (loader parity: sevyn-loader.c) --------------
function validId(id) {
  if (typeof id !== "string" || id.length < 1 || id.length > 64) return false;
  if (id === "shell") return false;
  if (!/[a-z0-9]/.test(id[0])) return false;
  return /^[a-z0-9_-]+$/.test(id);
}
function validVersion(v) {
  if (typeof v !== "string") return false;
  const parts = v.split(".");
  if (parts.length !== 3) return false;
  return parts.every((p) => /^\d{1,5}$/.test(p));
}
function validColor(c) {
  return typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c);
}
function validateManifest(raw) {
  let m;
  try {
    m = JSON.parse(raw);
  } catch (e) {
    fail("manifest.json is not valid JSON: " + e.message);
  }
  if (!m || typeof m !== "object" || Array.isArray(m))
    fail("manifest.json: top level must be an object");
  const allowed = new Set([
    "id",
    "name",
    "version",
    "color",
    "glyph",
    "permissions",
    "singleInstance",
    "renderer",
    "kind",
    "slot",
  ]);
  for (const k of Object.keys(m)) {
    if (!allowed.has(k))
      fail(
        `manifest.json: unknown field '${k}' (allowed: id, name, version, color, glyph, permissions, singleInstance, renderer, kind, slot)`,
      );
  }
  if (m.system === true || m.protected === true)
    fail("manifest.json: user builds are never system or protected apps");
  if (!validId(m.id)) fail(`manifest.json: invalid id '${m.id}'`);
  if (
    typeof m.name !== "string" ||
    m.name.length < 1 ||
    m.name.length > 64 ||
    m.name.includes("\n") ||
    m.name.includes("/")
  )
    fail("manifest.json: invalid name");
  if (!validVersion(m.version))
    fail(`manifest.json: invalid version '${m.version}' (want X.Y.Z)`);
  if (!validColor(m.color)) fail(`manifest.json: invalid color '${m.color}'`);
  if (
    typeof m.glyph !== "string" ||
    Buffer.byteLength(m.glyph, "utf8") < 1 ||
    Buffer.byteLength(m.glyph, "utf8") > 4
  )
    fail("manifest.json: invalid glyph");
  if (m.permissions !== undefined) {
    if (!Array.isArray(m.permissions))
      fail("manifest.json: permissions must be an array");
    for (const p of m.permissions) {
      if (typeof p !== "string" || !KNOWN_PERMISSIONS.has(p))
        fail(`manifest.json: unknown permission '${p}'`);
    }
  }
  if (m.singleInstance !== undefined && typeof m.singleInstance !== "boolean")
    fail("manifest.json: singleInstance must be a boolean");
  // B1b: the renderer field (reconciler default, fabric opt-in). The
  // host reads it at launch; the loader validates it on install.
  if (m.renderer !== undefined && m.renderer !== "reconciler" && m.renderer !== "fabric")
    fail(
      `manifest.json: renderer must be 'reconciler' or 'fabric' (got '${m.renderer}')`,
    );
  const SLOTS = [
    "dock",
    "top-bar",
    "launcher",
    "control-center",
    "notification-center",
    "desktop-widget",
  ];
  if (m.kind !== undefined && m.kind !== "app" && m.kind !== "shell-component")
    fail(`manifest.json: kind must be 'app' or 'shell-component' (got '${m.kind}')`);
  if (m.kind === "shell-component") {
    if (!SLOTS.includes(m.slot))
      fail(
        `manifest.json: shell-component slot must be one of ${SLOTS.join(", ")} (lock is never replaceable)`,
      );
  } else if (m.slot !== undefined)
    fail("manifest.json: slot requires kind 'shell-component'");
  return {
    kind: m.kind || "app",
    slot: m.slot || null,
    id: m.id,
    name: m.name,
    version: m.version,
    color: m.color,
    glyph: m.glyph,
    permissions: m.permissions || [],
    singleInstance: m.singleInstance !== undefined ? m.singleInstance : true,
    renderer: m.renderer !== undefined ? m.renderer : "reconciler",
  };
}

// --- minimal ZIP writer (no dependency) -------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
// Fixed DOS date (1980-01-01) so the output is deterministic.
function zipWrite(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const deflated = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 filenames
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x21, 12); // date 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(deflated.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, deflated);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(8, 10);
    c.writeUInt16LE(0, 12);
    c.writeUInt16LE(0x21, 14);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(deflated.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(nameBuf.length, 28);
    c.writeUInt16LE(0, 30); // extra
    c.writeUInt16LE(0, 32); // comment
    c.writeUInt16LE(0, 34); // disk
    c.writeUInt16LE(0, 36); // internal attrs
    c.writeUInt32LE(0, 38); // external attrs
    c.writeUInt32LE(offset, 42);
    central.push(c, nameBuf);
    offset += local.length + nameBuf.length + deflated.length;
  }
  const centralOffset = offset;
  let centralSize = 0;
  for (const c of central) centralSize += c.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralOffset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, ...central, end]);
}

// --- asset collection -------------------------------------------------
const MAX_ASSET_BYTES = 50 * 1024 * 1024;
function collectAssets(assetsDir) {
  const out = [];
  let total = 0;
  function walk(dir, rel) {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const r = rel ? rel + "/" + name : name;
      if (r.includes("..") || name.startsWith("/")) fail(`assets: bad path '${r}'`);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) fail(`assets: symlinks are not allowed ('${r}')`);
      if (st.isDirectory()) {
        walk(p, r);
      } else if (st.isFile()) {
        total += st.size;
        if (total > MAX_ASSET_BYTES) fail("assets: total size exceeds 50 MB");
        out.push({ name: "assets/" + r, data: readFileSync(p) });
      }
    }
  }
  if (existsSync(assetsDir)) walk(assetsDir, "");
  return out;
}

// --- main --------------------------------------------------------------
const srcDir = getArg("--src", "");
if (!srcDir) fail("usage: build-user-app.mjs --src <dir> [--out <bundle.sevyn>]");
const srcAbs = resolve(srcDir);
if (!existsSync(srcAbs) || !statSync(srcAbs).isDirectory())
  fail(`source dir not found: ${srcDir}`);
const manifestPath = join(srcAbs, "manifest.json");
if (!existsSync(manifestPath)) fail(`no manifest.json in ${srcDir}`);
const manifest = validateManifest(readFileSync(manifestPath, "utf8"));

const entryName = ["index.tsx", "index.ts", "index.js"].find((f) =>
  existsSync(join(srcAbs, f)),
);
if (!entryName) fail(`no index.tsx / index.ts / index.js in ${srcDir}`);
// The entry must actually mount something: render(...) from
// sevyn-renderer, or AppRegistry.runApplication(...) through the
// react-native shim. An entry that only defines/exports a
// component builds and installs cleanly, then launches blank —
// fail here, by name, instead (2026-12-18: the on-device AI's
// apps "built" but never appeared).
{
  const entrySrc = readFileSync(join(srcAbs, entryName), "utf8");
  if (!/\brender\s*\(/.test(entrySrc) && !/runApplication\s*\(/.test(entrySrc)) {
    fail(
      `${entryName} never renders: call render(React.createElement(App)) ` +
        `from 'sevyn-renderer', or AppRegistry.runApplication(...) ` +
        `from 'react-native' — exporting a component alone launches blank`,
    );
  }
}

const toolchain = resolve(
  getArg("--toolchain", process.env.SEVYN_APP_BUILD_TOOLCHAIN || HERE),
);
const hermesc = resolve(
  getArg("--hermesc", process.env.SEVYN_HERMESC || join(toolchain, "hermesc")),
);
const nodeModules = join(toolchain, "node_modules");
const rendererDir = join(toolchain, "renderer");
const hostModule = join(toolchain, "host.ts");
for (const [label, p] of [
  ["hermesc", hermesc],
  ["node_modules", nodeModules],
  ["renderer", join(rendererDir, "sevyn-renderer.js")],
  ["host module", hostModule],
  ["react-native shim", join(toolchain, "react-native.js")],
  ["list virtualization", join(toolchain, "list-scroll.js")],
  ["legend-list stub", join(toolchain, "stubs", "stub-legend-list.js")],
  ["reanimated stub", join(toolchain, "stubs", "stub-reanimated.js")],
  ["bottom-sheet stub", join(toolchain, "stubs", "stub-bottom-sheet.js")],
  ["gesture-handler stub", join(toolchain, "stubs", "stub-gesture-handler.js")],
  ["safe-area stub", join(toolchain, "stubs", "stub-safe-area.js")],
  ["screens stub", join(toolchain, "stubs", "stub-screens.js")],
  ["vector-icons stub", join(toolchain, "stubs", "stub-vector-icons.js")],
]) {
  if (!existsSync(p))
    fail(`toolchain incomplete: ${label} not found at ${p} (pass --toolchain <dir>)`);
}

const bundler = getArg("--bundler", process.env.SEVYN_BUNDLER || "esbuild");
if (bundler !== "esbuild" && bundler !== "metro")
  fail(`--bundler must be esbuild or metro (got '${bundler}')`);

// B1b: the renderer flag (reconciler default, fabric opt-in). The
// flag (or SEVYN_RENDERER) overrides the manifest's renderer field;
// the resolved renderer is written into the output manifest (only
// when fabric — reconciler bundles omit the field, the default) and
// passed to Metro so it bundles the real renderer for fabric apps.
// Never flipped in B1: the flag exists so a fabric bundle can be
// built and probed; the reconciler stays the default everywhere.
const renderer = getArg(
  "--renderer",
  process.env.SEVYN_RENDERER || manifest.renderer || "reconciler",
);
if (renderer !== "reconciler" && renderer !== "fabric")
  fail(`--renderer must be reconciler or fabric (got '${renderer}')`);
if (renderer === "fabric" && bundler !== "metro")
  fail("--renderer fabric requires --bundler metro (Fabric runs the real react-native)");

const tmpDir = mkdtempSync(join(tmpdir(), "sevyn-app-build-"));
const jsOut = join(tmpDir, "app.js");
const hbcOut = join(tmpDir, "app.hbc");

if (bundler === "metro") {
  // Metro mode needs the Metro driver + config + the real-package
  // substitutions staged in the toolchain, on top of the shared
  // checks above (hermesc, node_modules, renderer, host, shim,
  // P1-B stubs — the Metro bundle still loads the shim through the
  // rn/ adapters, and still compiles with hermesc).
  const metroFiles = [
    ["Metro driver", join(toolchain, "build-metro.mjs")],
    ["Metro config", join(toolchain, "metro.config.js")],
    ["Metro babel config", join(toolchain, "babel.config.js")],
    ["Metro pre-module", join(toolchain, "env.js")],
    ["empty stub", join(toolchain, "stubs", "stub-empty.js")],
    [
      "turbo-module-registry stub",
      join(toolchain, "stubs", "stub-turbo-module-registry.js"),
    ],
    ["renderer-proxy stub", join(toolchain, "stubs", "stub-renderer-proxy.js")],
    ["native-module stub", join(toolchain, "stubs", "stub-native-module.js")],
    ["View adapter", join(toolchain, "rn", "view.js")],
    ["Text adapter", join(toolchain, "rn", "text.js")],
    ["Image adapter", join(toolchain, "rn", "image.js")],
    ["Pressable adapter", join(toolchain, "rn", "pressable.js")],
    ["ScrollView adapter", join(toolchain, "rn", "scrollview.js")],
    ["TextInput adapter", join(toolchain, "rn", "textinput.js")],
    ["SafeAreaView adapter", join(toolchain, "rn", "safe-area-view.js")],
    ["Button adapter", join(toolchain, "rn", "button.js")],
    ["FlatList adapter", join(toolchain, "rn", "flat-list.js")],
    ["SectionList adapter", join(toolchain, "rn", "section-list.js")],
    ["VirtualizedList adapter", join(toolchain, "rn", "virtualized-list.js")],
    ["Modal adapter", join(toolchain, "rn", "modal.js")],
  ];
  for (const [label, p] of metroFiles) {
    if (!existsSync(p))
      fail(
        `toolchain incomplete for --bundler metro: ${label} not found at ${p} (pass --toolchain <dir>)`,
      );
  }
  // Vendor tree, same order as metro.config.js resolveVendor (which
  // is the source of truth — this is only the early, clear error).
  const vendorCandidates = [
    process.env.SEVYN_RN_VENDOR || "",
    join(toolchain, "vendor", "react-native-0.88"),
    join(toolchain, "..", "rn", "vendor", "react-native-0.88"),
  ].filter(Boolean);
  const vendorFound = vendorCandidates.some(
    (c) => existsSync(c) && existsSync(join(c, "package.json")),
  );
  if (!vendorFound)
    fail(
      "toolchain incomplete for --bundler metro: no react-native vendor tree " +
        "(looked for SEVYN_RN_VENDOR, <toolchain>/vendor/react-native-0.88, " +
        "<toolchain>/../rn/vendor/react-native-0.88)",
    );
  // Metro's own driver: bundles the entry against the vendored real
  // package into jsOut. Its stdout stays visible (Metro progress +
  // errors); a non-zero exit fails here with a clear line.
  const r = spawnSync(
    process.execPath,
    [
      join(toolchain, "build-metro.mjs"),
      "--src",
      srcAbs,
      "--out",
      jsOut,
      "--toolchain",
      toolchain,
      "--renderer",
      renderer,
    ],
    { stdio: "inherit" },
  );
  if (r.status !== 0) fail(`Metro bundling failed (exit ${r.status})`);
} else {
  await build({
    entryPoints: [join(srcAbs, entryName)],
    bundle: true,
    alias: {
      react: join(nodeModules, "react"),
      "react-reconciler": join(nodeModules, "react-reconciler"),
      // Phase 1 bridge (Shape B): the RN shim, staged in the toolchain
      // next to this script — `from 'react-native'` resolves to it.
      "react-native": join(toolchain, "react-native.js"),
      // P1-B stub set: file copies of the Tokrah stubs, staged in
      // stubs/ next to this script — `from 'react-native-reanimated'`
      // (and the rest) resolves to the inert stub, never throws at
      // load, and fails loudly above if a stub file is missing.
      "react-native-reanimated": join(toolchain, "stubs", "stub-reanimated.js"),
      "@gorhom/bottom-sheet": join(toolchain, "stubs", "stub-bottom-sheet.js"),
      "react-native-gesture-handler": join(toolchain, "stubs", "stub-gesture-handler.js"),
      "react-native-safe-area-context": join(toolchain, "stubs", "stub-safe-area.js"),
      "react-native-screens": join(toolchain, "stubs", "stub-screens.js"),
      "@expo/vector-icons": join(toolchain, "stubs", "stub-vector-icons.js"),
      "@legendapp/list": join(toolchain, "stubs", "stub-legend-list.js"),
      "sevyn-renderer": join(rendererDir, "sevyn-renderer.js"),
      "sevyn-host": hostModule,
      "@sevynos/shell": join(toolchain, "shell-sdk.js"),
      "sevyn-map-view": join(rendererDir, "sevyn-map-view.tsx"),
      "sevyn-web-view": join(rendererDir, "sevyn-web-view.tsx"),
      // One map platform slice 1: RN MapLibre API over the
      // native SevynMapView engine (either import name).
      "@sevynos/react-native-maplibre": join(rendererDir, "maplibre", "index.tsx"),
      "@maplibre/maplibre-react-native": join(rendererDir, "maplibre", "index.tsx"),
    },
    nodePaths: [nodeModules],
    format: "iife",
    platform: "neutral",
    target: "es2019",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    outfile: jsOut,
    logLevel: "warning",
  });

  // Hermes-safe CJS interop (same rewrite as the stock builds):
  // esbuild's __copyProps defines each copied export as a GETTER
  // closing over the loop variable; Hermes 0.13.0 shares that binding
  // across iterations, so every getter reads the LAST export. Read
  // the value EAGERLY as a data property instead. Unlike the stock
  // builds the helper count varies with the entry's imports, so
  // rewrite ALL occurrences and fail loudly if the needle survives
  // (esbuild helper changed). Metro mode skips this: Metro emits no
  // esbuild __copyProps helper.
  {
    const src = readFileSync(jsOut, "utf8");
    const needle = "get: () => from[key]";
    const hits = src.split(needle).length - 1;
    if (hits > 0) {
      writeFileSync(jsOut, src.split(needle).join("value: from[key]"));
      console.log(`rewrote ${hits} __copyProps getter(s) (Hermes-safe)`);
    }
    const after = readFileSync(jsOut, "utf8");
    if (after.includes(needle))
      fail("__copyProps rewrite did not apply; esbuild helper changed");
  }
}

// hermesc warns about undeclared globals (window, process, Sevyn, …)
// that the host provides at runtime — same warnings the stock builds
// show. Keep the terminal clean: swallow stderr on success, print it
// only when hermesc fails.
{
  const r = spawnSync(hermesc, ["-emit-binary", "-out", hbcOut, jsOut], {
    stdio: ["ignore", "inherit", "pipe"],
    encoding: "utf8",
  });
  if (r.status !== 0) {
    if (r.stderr) process.stderr.write(r.stderr);
    fail(`hermesc failed (exit ${r.status})`);
  }
}

const hbc = readFileSync(hbcOut);
rmSync(tmpDir, { recursive: true, force: true });
const bundleHash = createHash("sha256").update(hbc).digest("hex");
const outManifest = {
  id: manifest.id,
  name: manifest.name,
  version: manifest.version,
  entry: "app.hbc",
  color: manifest.color,
  glyph: manifest.glyph,
  system: false,
  protected: false,
  singleInstance: manifest.singleInstance,
  permissions: manifest.permissions,
  bundleHash,
  // B1b: the renderer field is written only when fabric (opt-in);
  // reconciler bundles omit it — the field's absence IS the default.
  ...(renderer === "fabric" ? { renderer: "fabric" } : {}),
  ...(manifest.kind === "shell-component"
    ? { kind: manifest.kind, slot: manifest.slot }
    : {}),
};
const entries = [
  {
    name: "manifest.json",
    data: Buffer.from(JSON.stringify(outManifest, null, 2) + "\n", "utf8"),
  },
  { name: "app.hbc", data: hbc },
];
const assets = collectAssets(join(srcAbs, "assets"));
if (assets.length === 0) {
  entries.push({
    name: "assets/icon.txt",
    data: Buffer.from(manifest.name + "\n", "utf8"),
  });
} else {
  entries.push(...assets);
}
const outPath = (() => {
  const raw = getArg("--out", join(process.cwd(), manifest.id + ".sevyn"));
  const resolved = resolve(raw);
  // --out may name an existing directory (e.g. `--out /data/`): the
  // bundle goes inside it as <id>.sevyn, matching the documented
  // default ("<id>.sevyn in the current dir"). Without this, the
  // write below throws a raw EISDIR stack trace.
  if (existsSync(resolved) && statSync(resolved).isDirectory())
    return join(resolved, manifest.id + ".sevyn");
  return resolved;
})();
try {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, zipWrite(entries));
} catch (e) {
  // Never a raw Node stack trace: name the output and the reason.
  fail(`cannot write output '${outPath}': ${e.message}`);
}
console.log(`built ${outPath} (${manifest.id} ${manifest.version})`);
if (manifest.kind === "shell-component") {
  // The trap behind the 2026-12-18 custom-dock failure: this
  // bundle is UNSIGNED, and the loader refuses unsigned shell
  // components. Say so at build time, with the one-verb path
  // that builds + signs + installs + enables.
  console.log(
    "note: shell-component bundles require a signature — this " +
      "bundle is unsigned and will not install as-is. Run " +
      "`sevyn shell component apply <src-dir>` to build, sign, " +
      "install, and enable in one verb.",
  );
}
