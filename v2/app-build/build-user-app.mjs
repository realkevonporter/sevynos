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
//                   permissions?, singleInstance?, window?}
//                   window: {width?, height?, header?} — launch
//                   size (integers 100-4096, both or neither
//                   applied) and header:false to opt out of the
//                   compositor-drawn window header (the app
//                   draws its own controls; see README).
//   index.tsx (or index.ts / index.js) — the entry; must call render().
//   assets/ (optional) — copied verbatim into the bundle's assets/.
// Imports available to the entry: react, react-native (the v1 shim:
// View/Text/Image/Pressable/ScrollView/TextInput + the RN API surface
// it implements — see react-native.js next to this script),
// sevyn-renderer, sevyn-host (View/Text/Image/Pressable/ScrollView/
// TextInput string constants), plus the P1-B stub set (stubs/ next to
// this script): react-native-reanimated, react-native-gesture-handler,
// react-native-safe-area-context, react-native-screens,
// @expo/vector-icons, @legendapp/list, react-native-svg,
// @shopify/react-native-skia, expo-blur — file copies of the
// Tokrah stubs. Gesture,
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
//
// Agent actions (A2, @sevynos/agent): a source tree importing
// '@sevynos/agent' must carry a manifest `agent` block declaring the
// same catalog (action names + risks) the code declares with
// declareActions/action — drift fails the build. The validated block
// is written into the output manifest, so signing v2 covers the menu
// and its risk labels. This is a validator + drift check, not a
// generator: the manifest block is authored (or scaffolded) next to
// the code and the build refuses to ship the two out of sync.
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
  "location",
  "gamepad",
  "game",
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

// --- agent catalog validation (A2) ------------------------------------
// Schema mirrors agent-sdk.js (param builders + action()) so a block
// the SDK would produce validates here, and vice versa. Returns a
// normalized copy (known fields only, defaults filled) for the
// output manifest, or null when the manifest declares no agent block.
const AGENT_RISKS = new Set(["routine", "sensitive", "destructive"]);
const AGENT_PARAM_TYPES = new Set([
  "string",
  "number",
  "boolean",
  "enum",
  "file",
  "path",
  "user",
  "money",
  "secret",
]);
function validateAgentParam(actionName, pname, spec) {
  const where = `manifest.json: agent action '${actionName}' param '${pname}'`;
  if (!spec || typeof spec !== "object" || Array.isArray(spec))
    fail(`${where} must be an object`);
  const allowed = new Set([
    "type",
    "required",
    "describe",
    "sensitive",
    "maxLength",
    "pattern",
    "min",
    "max",
    "values",
    "accept",
    "currency",
  ]);
  for (const k of Object.keys(spec))
    if (!allowed.has(k)) fail(`${where}: unknown field '${k}'`);
  if (!AGENT_PARAM_TYPES.has(spec.type))
    fail(`${where}: type must be one of ${[...AGENT_PARAM_TYPES].join(", ")}`);
  const out = { type: spec.type };
  if (spec.required !== undefined) {
    if (typeof spec.required !== "boolean") fail(`${where}: required must be a boolean`);
    out.required = spec.required;
  }
  if (spec.describe !== undefined) {
    if (typeof spec.describe !== "string" || spec.describe.length > 500)
      fail(`${where}: describe must be a string (<=500 chars)`);
    out.describe = spec.describe;
  }
  if (spec.sensitive !== undefined) {
    if (typeof spec.sensitive !== "boolean")
      fail(`${where}: sensitive must be a boolean`);
    out.sensitive = spec.sensitive;
  }
  if (spec.type === "secret") out.sensitive = true;
  if (spec.maxLength !== undefined) {
    if (spec.type !== "string") fail(`${where}: maxLength only applies to string params`);
    if (!Number.isInteger(spec.maxLength) || spec.maxLength < 1)
      fail(`${where}: maxLength must be a positive integer`);
    out.maxLength = spec.maxLength;
  }
  if (spec.pattern !== undefined) {
    if (spec.type !== "string") fail(`${where}: pattern only applies to string params`);
    if (typeof spec.pattern !== "string") fail(`${where}: pattern must be a string`);
    try {
      new RegExp(spec.pattern);
    } catch (e) {
      fail(`${where}: pattern is not a valid regex: ${e.message}`);
    }
    out.pattern = spec.pattern;
  }
  for (const k of ["min", "max"]) {
    if (spec[k] !== undefined) {
      if (spec.type !== "number") fail(`${where}: ${k} only applies to number params`);
      if (typeof spec[k] !== "number" || !Number.isFinite(spec[k]))
        fail(`${where}: ${k} must be a finite number`);
      out[k] = spec[k];
    }
  }
  if (out.min !== undefined && out.max !== undefined && out.min > out.max)
    fail(`${where}: min must be <= max`);
  if (spec.type === "enum") {
    if (
      !Array.isArray(spec.values) ||
      spec.values.length === 0 ||
      spec.values.some((v) => typeof v !== "string" || !v) ||
      new Set(spec.values).size !== spec.values.length
    )
      fail(`${where}: enum values must be unique non-empty strings`);
    out.values = spec.values.slice();
  } else if (spec.values !== undefined) {
    fail(`${where}: values only applies to enum params`);
  }
  if (spec.accept !== undefined) {
    if (spec.type !== "file") fail(`${where}: accept only applies to file params`);
    if (
      !Array.isArray(spec.accept) ||
      spec.accept.some((a) => typeof a !== "string" || !a)
    )
      fail(`${where}: accept must be an array of glob strings`);
    out.accept = spec.accept.slice();
  }
  if (spec.currency !== undefined) {
    if (spec.type !== "money") fail(`${where}: currency only applies to money params`);
    if (typeof spec.currency !== "string" || !/^[A-Z]{3}$/.test(spec.currency))
      fail(`${where}: currency must be a 3-letter code (e.g. USD)`);
    out.currency = spec.currency;
  }
  return out;
}
function validateAgentBlock(agent, manifestId) {
  if (agent === undefined) return null;
  // The system.* namespace is reserved for stock/system actions; a
  // user app may not claim it by id, and action names may not use
  // the system_ prefix (the SDK refuses those too).
  if (
    typeof manifestId === "string" &&
    (manifestId.startsWith("system.") || manifestId.startsWith("system_"))
  )
    fail(`manifest.json: id '${manifestId}' is in the reserved system.* namespace`);
  if (!agent || typeof agent !== "object" || Array.isArray(agent))
    fail("manifest.json: agent must be an object");
  for (const k of Object.keys(agent))
    if (!["sdk", "description", "actions"].includes(k))
      fail(
        `manifest.json: agent: unknown field '${k}' (allowed: sdk, description, actions)`,
      );
  if (agent.sdk !== 1) fail(`manifest.json: agent.sdk must be 1 (got '${agent.sdk}')`);
  if (
    typeof agent.description !== "string" ||
    agent.description.length < 1 ||
    agent.description.length > 500
  )
    fail("manifest.json: agent.description must be a string (1..500 chars)");
  if (
    !Array.isArray(agent.actions) ||
    agent.actions.length < 1 ||
    agent.actions.length > 64
  )
    fail("manifest.json: agent.actions must be an array of 1..64 actions");
  const names = new Set();
  const actions = agent.actions.map((a) => {
    if (!a || typeof a !== "object" || Array.isArray(a))
      fail("manifest.json: agent action must be an object");
    for (const k of Object.keys(a))
      if (!["name", "description", "risk", "foreground", "params", "undo"].includes(k))
        fail(`manifest.json: agent action: unknown field '${k}'`);
    if (typeof a.name !== "string" || !/^[a-z][a-z0-9_]*$/.test(a.name))
      fail(`manifest.json: agent action name '${a.name}' must be snake_case`);
    if (a.name.startsWith("system_"))
      fail(
        `manifest.json: agent action '${a.name}' is in the reserved system_ namespace`,
      );
    if (names.has(a.name)) fail(`manifest.json: duplicate agent action '${a.name}'`);
    names.add(a.name);
    if (
      typeof a.description !== "string" ||
      a.description.length < 1 ||
      a.description.length > 500
    )
      fail(`manifest.json: agent action '${a.name}' needs a plain-English description`);
    const risk = a.risk === undefined ? "routine" : a.risk;
    if (!AGENT_RISKS.has(risk))
      fail(
        `manifest.json: agent action '${a.name}' risk must be routine|sensitive|destructive`,
      );
    if (a.foreground !== undefined && typeof a.foreground !== "boolean")
      fail(`manifest.json: agent action '${a.name}' foreground must be a boolean`);
    const params = {};
    if (a.params !== undefined) {
      if (!a.params || typeof a.params !== "object" || Array.isArray(a.params))
        fail(`manifest.json: agent action '${a.name}' params must be an object`);
      const entries = Object.entries(a.params);
      if (entries.length > 32)
        fail(`manifest.json: agent action '${a.name}' has too many params (max 32)`);
      for (const [pname, pspec] of entries) {
        if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(pname))
          fail(`manifest.json: agent action '${a.name}' param '${pname}' has a bad name`);
        params[pname] = validateAgentParam(a.name, pname, pspec);
      }
    }
    const out = {
      name: a.name,
      description: a.description,
      risk,
      foreground: a.foreground === true,
      params,
    };
    if (a.undo !== undefined) {
      if (typeof a.undo !== "string" || !/^[a-z][a-z0-9_]*$/.test(a.undo))
        fail(`manifest.json: agent action '${a.name}' undo must name another action`);
      out.undo = a.undo;
    }
    return out;
  });
  for (const a of actions)
    if (a.undo !== undefined && !names.has(a.undo))
      fail(
        `manifest.json: agent action '${a.name}' undo '${a.undo}' is not a declared action`,
      );
  return { sdk: 1, description: agent.description, actions };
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
    "agent",
    "schemes",
    "window",
  ]);
  for (const k of Object.keys(m)) {
    if (!allowed.has(k))
      fail(
        `manifest.json: unknown field '${k}' (allowed: id, name, version, color, glyph, permissions, singleInstance, renderer, kind, slot, agent, schemes, window)`,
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
  if (m.schemes !== undefined) {
    // Deep-link schemes (S4): `sevyn open <scheme>://...` routes to
    // this app. Reserved schemes belong to the system.
    const RESERVED = new Set([
      "http",
      "https",
      "file",
      "about",
      "sevyn",
      "mailto",
      "tel",
    ]);
    if (!Array.isArray(m.schemes) || m.schemes.length > 8)
      fail("manifest.json: schemes must be an array of at most 8 URL schemes");
    for (const sc of m.schemes) {
      if (
        typeof sc !== "string" ||
        !/^[a-z][a-z0-9+.-]{0,31}$/.test(sc) ||
        RESERVED.has(sc)
      )
        fail(`manifest.json: scheme '${sc}' is invalid or reserved`);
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
  // Launch window block (loader parity): {width?, height?,
  // header?}. header:false opts out of the compositor-drawn
  // window header; width/height size the launch window (appd
  // applies them only as a pair). Normalized to the known
  // fields only; an empty block is omitted from the output.
  let windowBlock = null;
  if (m.window !== undefined) {
    if (!m.window || typeof m.window !== "object" || Array.isArray(m.window))
      fail("manifest.json: window must be an object");
    for (const k of Object.keys(m.window)) {
      if (k !== "width" && k !== "height" && k !== "header")
        fail(
          `manifest.json: window: unknown field '${k}' (allowed: width, height, header)`,
        );
    }
    if (m.window.header !== undefined && typeof m.window.header !== "boolean")
      fail("manifest.json: window.header must be a boolean");
    for (const dim of ["width", "height"]) {
      const v = m.window[dim];
      if (
        v !== undefined &&
        (!Number.isInteger(v) || v < 100 || v > 4096)
      )
        fail(`manifest.json: window.${dim} must be an integer 100-4096`);
    }
    windowBlock = {};
    if (m.window.width !== undefined) windowBlock.width = m.window.width;
    if (m.window.height !== undefined) windowBlock.height = m.window.height;
    if (m.window.header !== undefined) windowBlock.header = m.window.header;
    if (Object.keys(windowBlock).length === 0) windowBlock = null;
  }
  return {
    kind: m.kind || "app",
    slot: m.slot || null,
    id: m.id,
    name: m.name,
    version: m.version,
    color: m.color,
    glyph: m.glyph,
    permissions: m.permissions || [],
    schemes: m.schemes || [],
    singleInstance: m.singleInstance !== undefined ? m.singleInstance : true,
    renderer: m.renderer !== undefined ? m.renderer : "reconciler",
    agent: validateAgentBlock(m.agent, m.id),
    window: windowBlock,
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
    c.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attrs: 0644 regular (readable installed bundle)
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

// --- agent drift check (A2) -------------------------------------------
// Static scan of the app source (entry + sibling modules, excluding
// node_modules/assets): does it import '@sevynos/agent', and which
// action("name", {risk: "..."}) declarations does it make? Names and
// risks must be string literals — the catalog is signed, so the build
// refuses a declaration it cannot read exactly rather than guessing.
// (Full extraction/generation from declareActions is deliberately not
// attempted: the manifest block is the authored catalog, this check
// keeps code and catalog from drifting apart.)
function collectSourceFiles(dir, rel, out) {
  for (const name of readdirSync(dir).sort()) {
    if (name === "node_modules" || name === "assets" || name.startsWith(".")) continue;
    const p = join(dir, name);
    const r = rel ? rel + "/" + name : name;
    const st = lstatSync(p);
    if (st.isDirectory()) collectSourceFiles(p, r, out);
    else if (st.isFile() && /\.(tsx?|jsx?)$/.test(name) && out.length < 512)
      out.push({ rel: r, text: readFileSync(p, "utf8") });
  }
  return out;
}
function scanAgentSource(srcAbs) {
  const files = collectSourceFiles(srcAbs, "", []);
  let importsAgent = false;
  let declares = false;
  const actions = new Map(); // name -> risk
  for (const { rel, text } of files) {
    if (/(?:from\s+|require\(\s*|import\s+)["']@sevynos\/agent["']/.test(text))
      importsAgent = true;
    if (/\bdeclareActions\s*\(/.test(text)) declares = true;
    const re = /\baction\s*\(\s*["'`]([a-z][a-z0-9_]*)["'`]\s*,/g;
    let m;
    const hits = [];
    while ((m = re.exec(text)) !== null) hits.push({ name: m[1], at: m.index });
    for (let i = 0; i < hits.length; i++) {
      const segEnd = i + 1 < hits.length ? hits[i + 1].at : text.length;
      // The spec object follows the name; bound the risk search to
      // this action's segment (next action or 4 KiB, whichever first)
      // so a later action's risk is never attributed to this one.
      const seg = text.slice(hits[i].at, Math.min(segEnd, hits[i].at + 4096));
      const riskLit = seg.match(/\brisk\s*:\s*["'`](routine|sensitive|destructive)["'`]/);
      let risk = "routine"; // the SDK default when risk is omitted
      if (riskLit) risk = riskLit[1];
      else if (/\brisk\s*:/.test(seg))
        fail(
          `${rel}: agent action '${hits[i].name}' risk must be a string literal ` +
            `("routine"|"sensitive"|"destructive") so the signed catalog can be verified`,
        );
      if (actions.has(hits[i].name) && actions.get(hits[i].name) !== risk)
        fail(
          `${rel}: agent action '${hits[i].name}' declared twice with different risks`,
        );
      actions.set(hits[i].name, risk);
    }
  }
  return { importsAgent, declares, actions };
}
function checkAgentDrift(srcAbs, manifest) {
  const scan = scanAgentSource(srcAbs);
  if (!scan.importsAgent && !manifest.agent) return scan;
  if (scan.importsAgent && !manifest.agent)
    fail(
      "source imports '@sevynos/agent' but manifest.json has no agent block — " +
        "declare the same catalog in manifest.json (agent: {sdk: 1, description, actions}) " +
        "so it is covered by signing",
    );
  if (!scan.importsAgent && manifest.agent)
    fail(
      "manifest.json declares agent actions but the source never imports " +
        "'@sevynos/agent' — the catalog would advertise actions nothing implements",
    );
  if (!scan.declares)
    fail("source imports '@sevynos/agent' but never calls declareActions(...)");
  const declared = new Map(manifest.agent.actions.map((a) => [a.name, a.risk]));
  const drift = [];
  for (const [name, risk] of scan.actions) {
    if (!declared.has(name)) drift.push(`'${name}' in code, missing from manifest`);
    else if (declared.get(name) !== risk)
      drift.push(`'${name}' risk ${risk} in code, ${declared.get(name)} in manifest`);
  }
  for (const name of declared.keys())
    if (!scan.actions.has(name)) drift.push(`'${name}' in manifest, missing from code`);
  if (drift.length)
    fail("agent catalog drift between code and manifest.json: " + drift.join("; "));
  return scan;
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
  if (
    !/\brender\s*\(/.test(entrySrc) &&
    !/runApplication\s*\(/.test(entrySrc) &&
    // Fabric entries register the root component; the native side
    // owns the mount (AppRegistry + startSurface). Messages is the
    // pure form — no error-boundary render() to trip the check above.
    !/registerComponent\s*\(/.test(entrySrc)
  ) {
    fail(
      `${entryName} never renders: call render(React.createElement(App)) ` +
        `from 'sevyn-renderer', or AppRegistry.runApplication(...) ` +
        `from 'react-native' — exporting a component alone launches blank`,
    );
  }
}

const agentScan = checkAgentDrift(srcAbs, manifest);

const toolchain = resolve(
  getArg("--toolchain", process.env.SEVYN_APP_BUILD_TOOLCHAIN || HERE),
);
if (agentScan.importsAgent && !existsSync(join(toolchain, "agent-sdk.js")))
  fail(
    `toolchain incomplete: agent SDK not found at ${join(toolchain, "agent-sdk.js")} ` +
      "(the app imports '@sevynos/agent'; stage agent-sdk.js in the toolchain)",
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
  ["legend-list stub", join(toolchain, "stubs", "legend-list.js")],
  ["svg stub", join(toolchain, "stubs", "stub-svg.js")],
  ["skia stub", join(toolchain, "stubs", "stub-skia.js")],
  ["expo-blur stub", join(toolchain, "stubs", "stub-expo-blur.js")],
  ["expo-updates stub", join(toolchain, "stubs", "stub-expo-updates.js")],
  ["expo-font module", join(toolchain, "stubs", "expo-font.js")],
  ["multi-slider stub", join(toolchain, "stubs", "stub-multi-slider.js")],
  ["reanimated stub", join(toolchain, "stubs", "stub-reanimated.js")],
  ["bottom-sheet stub", join(toolchain, "stubs", "stub-bottom-sheet.js")],
  ["gesture-handler stub", join(toolchain, "stubs", "stub-gesture-handler.js")],
  ["safe-area stub", join(toolchain, "stubs", "stub-safe-area.js")],
  ["screens stub", join(toolchain, "stubs", "stub-screens.js")],
  [
    "@expo/vector-icons package",
    join(nodeModules, "@expo", "vector-icons", "package.json"),
  ],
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
      // Real @expo/vector-icons (pinned in toolchain node_modules);
      // subpath imports (@expo/vector-icons/Ionicons) resolve into
      // the package. Its .ttf asset imports are emptied by the
      // loader below — the host resolves the family against the
      // bundle's assets/fonts, packed after bundling.
      "@expo/vector-icons": join(nodeModules, "@expo", "vector-icons"),
      "@legendapp/list": join(toolchain, "stubs", "legend-list.js"),
      "react-native-svg": join(toolchain, "stubs", "stub-svg.js"),
      "@shopify/react-native-skia": join(toolchain, "stubs", "stub-skia.js"),
      "expo-blur": join(toolchain, "stubs", "stub-expo-blur.js"),
      // expo-updates: real package throws at module scope (no
      // ExpoUpdates native module); disabled/embedded stub.
      "expo-updates": join(toolchain, "stubs", "stub-expo-updates.js"),
      // Real expo-font (host-registry backed, not a stub).
      "expo-font": join(toolchain, "stubs", "expo-font.js"),
      "expo": join(toolchain, "stubs", "stub-expo.js"),
      "expo-audio": join(toolchain, "stubs", "stub-expo-audio.js"),
      "expo-video": join(toolchain, "stubs", "stub-expo-video.js"),
      "expo-image": join(toolchain, "stubs", "stub-expo-image.js"),
      "expo-linear-gradient": join(toolchain, "stubs", "stub-expo-linear-gradient.js"),
      "expo-clipboard": join(toolchain, "stubs", "stub-expo-clipboard.js"),
      "expo-crypto": join(toolchain, "stubs", "stub-expo-crypto.js"),
      "expo-file-system": join(toolchain, "stubs", "stub-expo-file-system.js"),
      "expo-secure-store": join(toolchain, "stubs", "stub-expo-secure-store.js"),
      "expo-linking": join(toolchain, "stubs", "stub-expo-linking.js"),
      "expo-notifications": join(toolchain, "stubs", "stub-expo-notifications.js"),
      "expo-media-library": join(toolchain, "stubs", "stub-expo-media-library.js"),
      "expo-image-picker": join(toolchain, "stubs", "stub-expo-image-picker.js"),
      "expo-document-picker": join(toolchain, "stubs", "stub-expo-document-picker.js"),
      "expo-location": join(toolchain, "stubs", "stub-expo-location.js"),
      "expo-web-browser": join(toolchain, "stubs", "stub-expo-web-browser.js"),
      "expo-auth-session": join(toolchain, "stubs", "stub-expo-auth-session.js"),
      "expo-sharing": join(toolchain, "stubs", "stub-expo-sharing.js"),
      "expo-symbols": join(toolchain, "stubs", "stub-expo-symbols.js"),
      "expo-constants": join(toolchain, "stubs", "stub-expo-constants.js"),
      "expo-device": join(toolchain, "stubs", "stub-expo-device.js"),
      "expo-status-bar": join(toolchain, "stubs", "stub-expo-status-bar.js"),
      "expo-tracking-transparency": join(toolchain, "stubs", "stub-expo-tracking-transparency.js"),
      "expo-haptics": join(toolchain, "stubs", "stub-expo-haptics.js"),
      "expo-keep-awake": join(toolchain, "stubs", "stub-expo-keep-awake.js"),
      "expo-screen-capture": join(toolchain, "stubs", "stub-expo-screen-capture.js"),
      "expo-background-task": join(toolchain, "stubs", "stub-expo-background-task.js"),
      "expo-task-manager": join(toolchain, "stubs", "stub-expo-task-manager.js"),
      "expo-widgets": join(toolchain, "stubs", "stub-expo-widgets.js"),
      "expo-iap": join(toolchain, "stubs", "stub-expo-iap.js"),
      "expo-apple-authentication": join(toolchain, "stubs", "stub-expo-apple-authentication.js"),
      "expo-localization": join(toolchain, "stubs", "stub-expo-localization.js"),
      "expo-sqlite": join(toolchain, "stubs", "stub-expo-sqlite.js"),
      "expo-glass-effect": join(toolchain, "stubs", "stub-expo-glass-effect.js"),
      "expo-splash-screen": join(toolchain, "stubs", "stub-expo-splash-screen.js"),
      "expo-file-system/legacy": join(toolchain, "stubs", "stub-expo-file-system.js"),
      "expo-media-library/legacy": join(toolchain, "stubs", "stub-expo-media-library.js"),
      "@expo/ui": join(toolchain, "stubs", "stub-expo-ui.js"),
      "@expo/ui/swift-ui": join(toolchain, "stubs", "stub-expo-ui.js"),
      "@expo/ui/swift-ui/modifiers": join(toolchain, "stubs", "stub-expo-ui.js"),
      "@expo/ui/community/datetime-picker": join(toolchain, "stubs", "stub-expo-ui.js"),
      "expo-camera": join(toolchain, "stubs", "stub-expo-camera.js"), // loud-unmapped
      "expo-av": join(toolchain, "stubs", "stub-expo-av.js"), // loud-unmapped
      "expo-sensors": join(toolchain, "stubs", "stub-expo-sensors.js"), // loud-unmapped
      "expo-battery": join(toolchain, "stubs", "stub-expo-battery.js"), // loud-unmapped
      "expo-brightness": join(toolchain, "stubs", "stub-expo-brightness.js"), // loud-unmapped
      "expo-calendar": join(toolchain, "stubs", "stub-expo-calendar.js"), // loud-unmapped
      "expo-contacts": join(toolchain, "stubs", "stub-expo-contacts.js"), // loud-unmapped
      "expo-mail-composer": join(toolchain, "stubs", "stub-expo-mail-composer.js"), // loud-unmapped
      "expo-print": join(toolchain, "stubs", "stub-expo-print.js"), // loud-unmapped
      "expo-speech": join(toolchain, "stubs", "stub-expo-speech.js"), // loud-unmapped
      "expo-network": join(toolchain, "stubs", "stub-expo-network.js"), // loud-unmapped
      "expo-cellular": join(toolchain, "stubs", "stub-expo-cellular.js"), // loud-unmapped
      "expo-application": join(toolchain, "stubs", "stub-expo-application.js"), // loud-unmapped
      "expo-asset": join(toolchain, "stubs", "stub-expo-asset.js"), // loud-unmapped
      "expo-manifests": join(toolchain, "stubs", "stub-expo-manifests.js"), // loud-unmapped
      "expo-router": join(toolchain, "stubs", "stub-expo-router.js"), // loud-unmapped
      "expo-navigation-bar": join(toolchain, "stubs", "stub-expo-navigation-bar.js"), // loud-unmapped
      "expo-system-ui": join(toolchain, "stubs", "stub-expo-system-ui.js"), // loud-unmapped
      "expo-background-fetch": join(toolchain, "stubs", "stub-expo-background-fetch.js"), // loud-unmapped
      "expo-store-review": join(toolchain, "stubs", "stub-expo-store-review.js"), // loud-unmapped
      "expo-intent-launcher": join(toolchain, "stubs", "stub-expo-intent-launcher.js"), // loud-unmapped
      "expo-random": join(toolchain, "stubs", "stub-expo-random.js"), // loud-unmapped
      "expo-barcode-scanner": join(toolchain, "stubs", "stub-expo-barcode-scanner.js"), // loud-unmapped
      "expo-face-detector": join(toolchain, "stubs", "stub-expo-face-detector.js"), // loud-unmapped
      "expo-gl": join(toolchain, "stubs", "stub-expo-gl.js"), // loud-unmapped
      "expo-maps": join(toolchain, "stubs", "stub-expo-maps.js"), // loud-unmapped
      "@ptomasroos/react-native-multi-slider": join(
        toolchain,
        "stubs",
        "stub-multi-slider.js",
      ),
      "sevyn-renderer": join(rendererDir, "sevyn-renderer.js"),
      "sevyn-host": hostModule,
      "@sevynos/shell": join(toolchain, "shell-sdk.js"),
      "@sevynos/agent": join(toolchain, "agent-sdk.js"),
      "sevyn-map-view": join(rendererDir, "sevyn-map-view.tsx"),
      "sevyn-web-view": join(rendererDir, "sevyn-web-view.tsx"),
      "sevyn-game-view": join(rendererDir, "sevyn-game-view.tsx"),
      // One map platform slice 1: RN MapLibre API over the
      // native SevynMapView engine (either import name).
      "@sevynos/react-native-maplibre": join(rendererDir, "maplibre", "index.tsx"),
      "@maplibre/maplibre-react-native": join(rendererDir, "maplibre", "index.tsx"),
    },
    nodePaths: [nodeModules],
    format: "iife",
    platform: "neutral",
    // platform:"neutral" makes esbuild ignore package.json "main",
    // so the bare @expo/vector-icons alias (a package dir) fails to
    // resolve (Public build 51166562200). mainFields restores it;
    // subpath imports (@expo/vector-icons/Ionicons) still resolve.
    mainFields: ["main", "module"],
    target: "es2019",
    jsx: "automatic",
    define: {
      "process.env.NODE_ENV": '"production"',
      __DEV__: "false",
    },
    loader: { ".ttf": "empty", ".otf": "empty", ".js": "jsx" },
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
// Real @expo/vector-icons: pack the icon fonts the bundle actually
// references into assets/fonts/ (host registry loads them at app
// start; without them the glyphs are tofu). Detection is by the
// family names createIconSet embeds in the JS. A referenced family
// whose font is missing from the toolchain fails loudly.
const bundleJs = readFileSync(jsOut, "utf8");
const ICON_FONTS = [
  ["ionicons", "Ionicons.ttf"],
  ["material-community", "MaterialCommunityIcons.ttf"],
  [/["']material["']/, "MaterialIcons.ttf"],
  ["fontawesome", "FontAwesome.ttf"],
  ["feather", "Feather.ttf"],
  ["entypo", "Entypo.ttf"],
  ["antdesign", "AntDesign.ttf"],
  ["octicons", "Octicons.ttf"],
];
const iconFontAssets = [];
for (const [family, file] of ICON_FONTS) {
  const referenced =
    family instanceof RegExp ? family.test(bundleJs) : bundleJs.includes(family);
  if (!referenced) continue;
  const fontPath = join(
    nodeModules,
    "@expo",
    "vector-icons",
    "build",
    "vendor",
    "react-native-vector-icons",
    "Fonts",
    file,
  );
  if (!existsSync(fontPath))
    fail(
      `bundle references icon font '${file}' but ${fontPath} is missing from the toolchain`,
    );
  iconFontAssets.push({
    name: "assets/fonts/" + file,
    data: readFileSync(fontPath),
  });
}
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
  // A2: the validated agent catalog rides in the output manifest so
  // signing v2 covers it; absent when the app declares no actions.
  ...(manifest.agent ? { agent: manifest.agent } : {}),
  // S4: deep-link schemes ride in the output manifest (signing v2
  // covers them); absent when the app declares none.
  ...(manifest.schemes && manifest.schemes.length ? { schemes: manifest.schemes } : {}),
  // Launch window block (size / header opt-out) rides in the
  // output manifest; absent when the app declares none.
  ...(manifest.window ? { window: manifest.window } : {}),
};
const entries = [
  {
    name: "manifest.json",
    data: Buffer.from(JSON.stringify(outManifest, null, 2) + "\n", "utf8"),
  },
  { name: "app.hbc", data: hbc },
];
const assets = collectAssets(join(srcAbs, "assets"));
for (const font of iconFontAssets) {
  if (!assets.some((a) => a.name === font.name)) assets.push(font);
}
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
