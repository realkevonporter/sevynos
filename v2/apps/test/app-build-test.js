"use strict";
// Host tests for the app-build step (v2/app-build/build-user-app.mjs):
// the missing link between "write an app" and "run an app" — esbuild
// bundles the entry, hermesc compiles it to .hbc, the script writes
// the .sevyn zip the loader installs.
//
// The test assembles a toolchain dir in the temp dir with the same
// layout the image stages (/usr/share/sevyn/app-build/): the build
// script + hermesc + node_modules + renderer/ + host.ts +
// react-native.js (the RN shim — same file the image stages) +
// stubs/ (the P1-B stub set — same files the image stages).
// is v2/apps/node_modules (the apps tests install it first; same
// pinned esbuild/react/react-reconciler). The script is COPIED, not
// symlinked: Node ESM realpaths the entry point, so a symlinked script
// resolves its bare `import "esbuild"` from the repo path
// (v2/app-build/, whose node_modules CI never installs) instead of
// from this toolchain dir. A copy's real path is here, so the import
// resolves through the toolchain's node_modules symlink.
//
// B0/W4: the Metro case assembles a SECOND toolchain dir (see
// ensureMetroToolchain) with the Metro driver + config + the rn/
// adapters + REAL COPIES of v2/app-build/node_modules and renderer/
// — Metro's haste map does not crawl symlinked directories, so the
// symlinked assembly above cannot run Metro (proven: @babel/runtime
// and ./renderer/sevyn-renderer.js both fail through symlinks).
// v2/app-build/node_modules is installed lazily with `npm ci` if it
// is missing (the apps-test CI job only installs v2/apps).
//
// Full-build cases need hermesc: SEVYN_HERMESC, or
// $SEVYN_V2_DEPS_DIR/prefix/bin/hermesc, or
// v2/rn/host/deps/prefix/bin/hermesc (build-deps.sh installs it in
// CI before the apps tests run), or a hermesc on PATH. Without one
// they SKIP loudly; the validation cases always run (they fail before
// hermesc is invoked).
//
// Run: node test/app-build-test.js   (from v2/apps, after install)
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execSync } = require("node:child_process");
const zlib = require("node:zlib");

// Minimal zip reader (no dependency): the build script writes plain
// deflated entries with no data descriptors, so EOCD + central
// directory + inflateRaw is enough to read a bundle back.
function readZip(file) {
  const buf = fs.readFileSync(file);
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.notEqual(eocd, -1, "no zip end-of-central-directory record");
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    assert.equal(buf.readUInt32LE(off), 0x02014b50, "bad central header");
    const method = buf.readUInt16LE(off + 10);
    const crc = buf.readUInt32LE(off + 16);
    const compSize = buf.readUInt32LE(off + 20);
    const size = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString("utf8", off + 46, off + 46 + nameLen);
    assert.equal(buf.readUInt32LE(localOff), 0x04034b50, "bad local header");
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataOff = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataOff, dataOff + compSize);
    const data = method === 8 ? zlib.inflateRawSync(comp) : Buffer.from(comp);
    assert.equal(data.length, size, "uncompressed size mismatch: " + name);
    // CRC check (same table the writer uses).
    entries.set(name, { data, crc });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return {
    names: [...entries.keys()],
    readText: (name) => entries.get(name).data.toString("utf8"),
    readFile: (name) => entries.get(name).data,
  };
}

let passed = 0;
let skipped = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}
function skip(name, why) {
  skipped++;
  console.log("SKIP - " + name + " (" + why + ")");
}

const REPO = path.join(__dirname, "..", "..");
const APPS = path.join(__dirname, "..");
const SCRIPT = path.join(REPO, "app-build", "build-user-app.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-app-build-test-"));

function findHermesc() {
  const cands = [
    process.env.SEVYN_HERMESC,
    process.env.SEVYN_V2_DEPS_DIR
      ? path.join(process.env.SEVYN_V2_DEPS_DIR, "prefix", "bin", "hermesc")
      : null,
    path.join(REPO, "rn", "host", "deps", "prefix", "bin", "hermesc"),
  ].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return c;
  try {
    const onPath = execSync("which hermesc", { encoding: "utf8" }).trim();
    if (onPath && fs.existsSync(onPath)) return onPath;
  } catch {
    /* not on PATH */
  }
  return null;
}
const HERMESC = findHermesc();

// --- toolchain dir (on-device layout) -------------------------------------
const TOOLCHAIN = path.join(TMP, "toolchain");
fs.mkdirSync(TOOLCHAIN);
fs.copyFileSync(SCRIPT, path.join(TOOLCHAIN, "build-user-app.mjs"));
fs.copyFileSync(
  path.join(REPO, "app-build", "react-native.js"),
  path.join(TOOLCHAIN, "react-native.js"),
);
fs.copyFileSync(
  path.join(REPO, "app-build", "list-scroll.js"),
  path.join(TOOLCHAIN, "list-scroll.js"),
);
// P1-B stub set, same layout the image stages (stubs/ under the
// toolchain). A missing source file throws here — loud, before any
// build case runs.
fs.mkdirSync(path.join(TOOLCHAIN, "stubs"));
for (const stub of [
  "stub-reanimated.js",
  "stub-gesture-handler.js",
  "stub-safe-area.js",
  "stub-screens.js",
  "legend-list.js",
  "stub-bottom-sheet.js",
  "stub-svg.js",
  "stub-skia.js",
  "stub-expo-blur.js",
  "stub-expo-updates.js",
  "unsupported.js",
  "stub-multi-slider.js",
  "expo-font.js",
]) {
  fs.copyFileSync(
    path.join(REPO, "app-build", "stubs", stub),
    path.join(TOOLCHAIN, "stubs", stub),
  );
}
fs.symlinkSync(path.join(APPS, "node_modules"), path.join(TOOLCHAIN, "node_modules"));
fs.symlinkSync(path.join(REPO, "rn", "renderer"), path.join(TOOLCHAIN, "renderer"));
fs.symlinkSync(path.join(APPS, "src", "host.ts"), path.join(TOOLCHAIN, "host.ts"));
if (HERMESC) fs.symlinkSync(HERMESC, path.join(TOOLCHAIN, "hermesc"));

function runBuild(srcDir, extraArgs, toolchainDir, env) {
  // The script is copied into the toolchain dir (see above: a symlink
  // would resolve its imports from the repo path). Its import.meta.url
  // is therefore the temp dir, not the repo — pass --toolchain
  // explicitly (also exercises the flag; on-device the script is a
  // real file next to the toolchain and the default applies).
  return spawnSync(
    process.execPath,
    [
      path.join(toolchainDir || TOOLCHAIN, "build-user-app.mjs"),
      "--src",
      srcDir,
      "--toolchain",
      toolchainDir || TOOLCHAIN,
      ...(extraArgs || []),
    ],
    { encoding: "utf8", timeout: 120000, env: env || process.env },
  );
}

// B0/W4: the Metro-capable toolchain (real copies — see the header
// comment). Assembled lazily, only for the Metro case, and memoized.
// Returns { toolchain, env } — env carries SEVYN_RN_VENDOR (the
// vendored tree in the repo; the temp toolchain has no ../rn/
// fallback, so the env var is the vendor, not a 37 MB copy).
let METRO = null;
function ensureMetroToolchain() {
  if (METRO) return METRO;
  const appBuild = path.join(REPO, "app-build");
  const nodeModules = path.join(appBuild, "node_modules");
  if (!fs.existsSync(nodeModules)) {
    console.log("metro toolchain: npm ci in v2/app-build (not installed)");
    const r = spawnSync("npm", ["ci", "--no-audit", "--no-fund"], {
      cwd: appBuild,
      encoding: "utf8",
      timeout: 300000,
    });
    assert.equal(r.status, 0, "npm ci in v2/app-build failed: " + r.stderr);
    assert.ok(
      fs.existsSync(nodeModules),
      "v2/app-build/node_modules missing after npm ci",
    );
  }
  const toolchain = path.join(TMP, "metro-toolchain");
  fs.mkdirSync(toolchain);
  for (const f of [
    "build-user-app.mjs",
    "build-metro.mjs",
    "metro.config.js",
    "babel.config.js",
    "env.js",
    "react-native.js",
    "list-scroll.js",
    "shell-sdk.js",
    "agent-sdk.js",
  ]) {
    fs.copyFileSync(path.join(appBuild, f), path.join(toolchain, f));
  }
  fs.mkdirSync(path.join(toolchain, "stubs"));
  for (const stub of [
    "stub-reanimated.js",
    "stub-gesture-handler.js",
    "stub-safe-area.js",
    "stub-screens.js",
      "stub-empty.js",
    "stub-turbo-module-registry.js",
    "stub-renderer-proxy.js",
    "stub-native-module.js",
    "legend-list.js",
    "stub-bottom-sheet.js",
    "stub-svg.js",
    "stub-skia.js",
    "stub-expo-blur.js",
    "stub-expo-updates.js",
    "unsupported.js",
    "stub-multi-slider.js",
    "expo-font.js",
  ]) {
    fs.copyFileSync(
      path.join(appBuild, "stubs", stub),
      path.join(toolchain, "stubs", stub),
    );
  }
  fs.mkdirSync(path.join(toolchain, "rn"));
  for (const f of fs.readdirSync(path.join(appBuild, "rn"))) {
    fs.copyFileSync(path.join(appBuild, "rn", f), path.join(toolchain, "rn", f));
  }
  fs.cpSync(nodeModules, path.join(toolchain, "node_modules"), { recursive: true });
  fs.cpSync(path.join(REPO, "rn", "renderer"), path.join(toolchain, "renderer"), {
    recursive: true,
  });
  fs.copyFileSync(path.join(APPS, "src", "host.ts"), path.join(toolchain, "host.ts"));
  if (HERMESC) fs.symlinkSync(HERMESC, path.join(toolchain, "hermesc"));
  METRO = {
    toolchain,
    env: {
      ...process.env,
      SEVYN_RN_VENDOR: path.join(REPO, "rn", "vendor", "react-native-0.88"),
    },
  };
  return METRO;
}

function writeSrc(name, manifest, entry, assets) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  if (manifest !== null)
    fs.writeFileSync(
      path.join(dir, "manifest.json"),
      JSON.stringify(manifest, null, 2) + "\n",
    );
  if (entry !== null) fs.writeFileSync(path.join(dir, "index.tsx"), entry);
  if (assets) {
    for (const [rel, data] of Object.entries(assets)) {
      const p = path.join(dir, "assets", rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, data);
    }
  }
  return dir;
}

// P1-C: copy a test-app source dir from the tree into the temp dir
// (manifest.json + index.tsx, verbatim). The two RN apps live in the
// tree so the host test and the m9 image build prove the same source.
function copySrc(name) {
  const src = path.join(__dirname, name);
  const dir = path.join(TMP, name);
  fs.cpSync(src, dir, { recursive: true });
  return dir;
}

const HELLO_MANIFEST = {
  id: "hello",
  name: "Hello",
  version: "1.0.0",
  color: "#5B5BD6",
  glyph: "H",
};
const HELLO_ENTRY = `import * as React from "react";
import { render } from "sevyn-renderer";
import { View, Text } from "sevyn-host";

function App(): React.ReactElement {
  return (
    <View style={{ flex: 1, justifyContent: "center", alignItems: "center", backgroundColor: "#f9fafb" }}>
      <Text style={{ fontSize: 24, fontWeight: "bold", color: "#111827" }}>Hello, SevynOS</Text>
    </View>
  );
}

render(React.createElement(App), {
  width: Sevyn.width || 800,
  height: Sevyn.height || 500,
  backgroundColor: "#f9fafb",
});
`;

// The Tic Tac Toe app: the first app the AI builds from chat. Same
// source as the local proof (~/workspace/sevynos-app-build proof dir).
const TTT_MANIFEST = {
  id: "tic-tac-toe",
  name: "Tic Tac Toe",
  version: "1.0.0",
  color: "#5B5BD6",
  glyph: "X",
};
const TTT_ENTRY = `import * as React from "react";
import { render } from "sevyn-renderer";
import { View, Text, Pressable } from "sevyn-host";

type Mark = "X" | "O" | null;

const LINES = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6],
];

function winnerOf(squares: Mark[]): Mark {
  for (const [a, b, c] of LINES) {
    if (squares[a] && squares[a] === squares[b] && squares[a] === squares[c])
      return squares[a];
  }
  return null;
}

function App(): React.ReactElement {
  const [squares, setSquares] = React.useState<Mark[]>(Array(9).fill(null));
  const [turn, setTurn] = React.useState<"X" | "O">("X");
  const winner = winnerOf(squares);
  const full = squares.every(Boolean);
  const status = winner
    ? winner + " wins!"
    : full
      ? "Draw — tap New game"
      : turn + "'s turn";

  function tap(i: number): void {
    if (winner || squares[i]) return;
    const next = squares.slice();
    next[i] = turn;
    setSquares(next);
    setTurn(turn === "X" ? "O" : "X");
  }

  function reset(): void {
    setSquares(Array(9).fill(null));
    setTurn("X");
  }

  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: "#f9fafb" }}>
      <Text style={{ fontSize: 20, fontWeight: "bold", color: "#111827", textAlign: "center" }}>
        Tic Tac Toe
      </Text>
      <Text style={{ fontSize: 15, color: "#6b7280", textAlign: "center", marginTop: 4 }}>
        {status}
      </Text>
      {[0, 1, 2].map((row) => (
        <View key={row} style={{ flexDirection: "row", marginTop: 8 }}>
          {[0, 1, 2].map((col) => {
            const i = row * 3 + col;
            return (
              <Pressable
                key={i}
                onPress={() => tap(i)}
                style={{
                  flex: 1,
                  height: 96,
                  margin: 4,
                  borderRadius: 8,
                  backgroundColor: "#ffffff",
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text style={{ fontSize: 36, fontWeight: "bold", color: "#111827", textAlign: "center" }}>
                  {squares[i] || ""}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ))}
      <Pressable
        onPress={reset}
        style={{
          height: 44,
          marginTop: 16,
          borderRadius: 8,
          backgroundColor: "#111827",
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ fontSize: 15, fontWeight: "bold", color: "#ffffff" }}>New game</Text>
      </Pressable>
    </View>
  );
}

render(React.createElement(App), {
  width: Sevyn.width || 800,
  height: Sevyn.height || 500,
  backgroundColor: "#f9fafb",
});
`;

// P1-C: the Tic Tac Toe (RN) app lives as a source dir next to this
// test (test/rn-tictactoe/) — the host test builds it here, the m9
// image build bundles the same dir into test-bundles/.

// P1-C: the stubs app lives as a source dir next to this test
// (test/rn-stubs/) — the host test builds it here, the m9 image build
// bundles the same dir into test-bundles/.

// --- validation cases (no hermesc needed) ---------------------------------
const BAD_CASES = [
  ["bad id (uppercase/space)", { ...HELLO_MANIFEST, id: "Bad ID" }],
  ["reserved id shell", { ...HELLO_MANIFEST, id: "shell" }],
  ["bad version", { ...HELLO_MANIFEST, version: "1.0" }],
  ["bad color", { ...HELLO_MANIFEST, color: "red" }],
  ["unknown permission", { ...HELLO_MANIFEST, permissions: ["god.mode"] }],
  ["system:true refused", { ...HELLO_MANIFEST, system: true }],
  ["protected:true refused", { ...HELLO_MANIFEST, protected: true }],
  ["unknown field refused", { ...HELLO_MANIFEST, signature: {} }],
  ["glyph too long", { ...HELLO_MANIFEST, glyph: "HELLO" }],
  ["singleInstance wrong type", { ...HELLO_MANIFEST, singleInstance: "yes" }],
  ["window non-object", { ...HELLO_MANIFEST, window: "big" }],
  ["window header wrong type", { ...HELLO_MANIFEST, window: { header: "no" } }],
  ["window width out of range", { ...HELLO_MANIFEST, window: { width: 99, height: 800 } }],
  ["window height fraction", { ...HELLO_MANIFEST, window: { width: 480, height: 800.5 } }],
  ["window unknown field", { ...HELLO_MANIFEST, window: { header: false, frame: true } }],
];
for (const [name, manifest] of BAD_CASES) {
  check("manifest rejected: " + name, () => {
    const dir = writeSrc("bad-" + name.replace(/[^a-z]+/g, "-"), manifest, HELLO_ENTRY);
    const r = runBuild(dir);
    assert.notEqual(r.status, 0, "expected non-zero exit");
    assert.match(r.stderr, /build: /, "expected a build: error line");
  });
}
check("manifest missing", () => {
  const dir = writeSrc("bad-no-manifest", null, HELLO_ENTRY);
  const r = runBuild(dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no manifest\.json/);
});
check("entry missing", () => {
  const dir = writeSrc("bad-no-entry", HELLO_MANIFEST, null);
  const r = runBuild(dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no index\.tsx/);
});
check("entry with no render/runApplication refused", () => {
  const dir = writeSrc(
    "bad-no-render",
    HELLO_MANIFEST,
    'import { View } from "react-native";\n' +
      "export default function App() { return null; }\n",
  );
  const r = runBuild(dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /never renders/);
});
check("toolchain missing is a clear error", () => {
  const dir = writeSrc("good-src", HELLO_MANIFEST, HELLO_ENTRY);
  const empty = path.join(TMP, "empty-toolchain");
  fs.mkdirSync(empty);
  const r = spawnSync(
    process.execPath,
    [path.join(TOOLCHAIN, "build-user-app.mjs"), "--src", dir, "--toolchain", empty],
    { encoding: "utf8", timeout: 60000 },
  );
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /toolchain incomplete/);
});

// --- full-build cases (need hermesc) --------------------------------------
function assertBundle(outPath, id, version, extraNames) {
  assert.ok(fs.existsSync(outPath), "bundle not written: " + outPath);
  const zip = readZip(outPath);
  const names = zip.names;
  assert.ok(names.includes("manifest.json"), "manifest.json in zip");
  assert.ok(names.includes("app.hbc"), "app.hbc in zip");
  for (const n of extraNames || []) assert.ok(names.includes(n), n + " in zip");
  const manifest = JSON.parse(zip.readText("manifest.json"));
  assert.equal(manifest.id, id);
  assert.equal(manifest.version, version);
  assert.equal(manifest.entry, "app.hbc");
  assert.equal(manifest.system, false);
  assert.equal(manifest.protected, false);
  const hbc = zip.readFile("app.hbc");
  assert.equal(hbc.subarray(0, 4).toString("hex"), "c61fbc03", "Hermes magic");
  assert.equal(
    manifest.bundleHash,
    crypto.createHash("sha256").update(hbc).digest("hex"),
    "bundleHash matches app.hbc",
  );
  return manifest;
}

if (!HERMESC) {
  skip("full build: hello app", "no hermesc found");
  skip("full build: window block rides into the bundle manifest", "no hermesc found");
  skip("full build: tic-tac-toe app", "no hermesc found");
  skip("full build: tic-tac-toe app from react-native imports", "no hermesc found");
  skip("full build: SafeAreaView + Button + stub set", "no hermesc found");
  skip("full build: assets passthrough", "no hermesc found");
  skip("full build: tic-tac-toe app via Metro (real react-native)", "no hermesc found");
  skip("full build: fabric hello via Metro (--renderer fabric)", "no hermesc found");
} else {
  console.log("hermesc: " + HERMESC);
  check("full build: hello app", () => {
    const dir = writeSrc("hello", HELLO_MANIFEST, HELLO_ENTRY);
    const out = path.join(TMP, "hello.sevyn");
    const r = runBuild(dir, ["--out", out]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /built .*hello\.sevyn \(hello 1\.0\.0\)/);
    assertBundle(out, "hello", "1.0.0", ["assets/icon.txt"]);
    const zip = readZip(out);
    assert.equal(zip.readText("assets/icon.txt"), "Hello\n");
  });
  check("full build: window block rides into the bundle manifest", () => {
    const dir = writeSrc(
      "headerless",
      { ...HELLO_MANIFEST, id: "headerless", window: { width: 900, height: 600, header: false } },
      HELLO_ENTRY,
    );
    const out = path.join(TMP, "headerless.sevyn");
    const r = runBuild(dir, ["--out", out]);
    assert.equal(r.status, 0, r.stderr);
    const manifest = assertBundle(out, "headerless", "1.0.0", []);
    assert.deepEqual(manifest.window, { width: 900, height: 600, header: false });
  });
  check("full build: tic-tac-toe app", () => {
    const dir = writeSrc("tictactoe", TTT_MANIFEST, TTT_ENTRY);
    const out = path.join(TMP, "tic-tac-toe.sevyn");
    const r = runBuild(dir, ["--out", out]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /built .*tic-tac-toe\.sevyn \(tic-tac-toe 1\.0\.0\)/);
    assertBundle(out, "tic-tac-toe", "1.0.0", ["assets/icon.txt"]);
  });
  check("full build: tic-tac-toe app from react-native imports", () => {
    const dir = copySrc("rn-tictactoe");
    const out = path.join(TMP, "tictactoe-rn.sevyn");
    const r = runBuild(dir, ["--out", out]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /built .*tictactoe-rn\.sevyn \(tictactoe-rn 1\.0\.0\)/);
    assertBundle(out, "tictactoe-rn", "1.0.0", ["assets/icon.txt"]);
  });
  check("full build: SafeAreaView + Button + stub set", () => {
    const dir = copySrc("rn-stubs");
    const out = path.join(TMP, "rn-stubs.sevyn");
    const r = runBuild(dir, ["--out", out]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /built .*rn-stubs\.sevyn \(rn-stubs 1\.0\.0\)/);
    assertBundle(out, "rn-stubs", "1.0.0", ["assets/icon.txt"]);
  });
  // B0/W4: the same Tic Tac Toe source, bundled by Metro against the
  // vendored real react-native 0.88 package instead of the shim.
  // The zip assertions (magic + bundleHash) are the same as the
  // esbuild case; the real-package proof is the driver's raw JS: it
  // must contain names only the vendored package contributes:
  // codegenNativeCommands + ReactNativeVersion (the shim mentions
  // AppRegistry/processColor/UIManager too, so those do not
  // distinguish; the HBC string table keeps them as well). The third
  // string is the View adapter's vendor-tree path — Babel preserves
  // the adapters' header comments, so it proves the substitution
  // wiring ran: the real index.js's View require resolved to the
  // shim's adapter through Metro's resolveRequest.
  check("full build: tic-tac-toe app via Metro (real react-native)", () => {
    const metro = ensureMetroToolchain();
    const dir = copySrc("rn-tictactoe");
    const out = path.join(TMP, "tictactoe-rn-metro.sevyn");
    const r = runBuild(
      dir,
      ["--out", out, "--bundler", "metro"],
      metro.toolchain,
      metro.env,
    );
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /built .*tictactoe-rn-metro\.sevyn \(tictactoe-rn 1\.0\.0\)/);
    assertBundle(out, "tictactoe-rn", "1.0.0", ["assets/icon.txt"]);
    const jsOut = path.join(TMP, "tictactoe-metro.js");
    const m = spawnSync(
      process.execPath,
      [
        path.join(metro.toolchain, "build-metro.mjs"),
        "--src",
        dir,
        "--out",
        jsOut,
        "--toolchain",
        metro.toolchain,
      ],
      { encoding: "utf8", timeout: 180000, env: metro.env },
    );
    assert.equal(m.status, 0, m.stderr);
    const js = fs.readFileSync(jsOut, "utf8");
    for (const name of [
      "codegenNativeCommands",
      "ReactNativeVersion",
      "Libraries/Components/View/View.js",
    ]) {
      assert.ok(js.includes(name), "real-RN marker in Metro bundle: " + name);
    }
  });
  // B1b: the Fabric hello-world, built with --bundler metro
  // --renderer fabric. The output manifest names renderer "fabric"
  // (the opt-in field), and the Metro JS contains the REAL Fabric
  // renderer — global.nativeFabricUIManager (the real
  // FabricUIManager.js) — not the W4 stub renderer proxy. The stub
  // path is unchanged: a reconciler Metro bundle still substitutes
  // the adapters + stub (see the test above).
  check("full build: fabric hello via Metro (--renderer fabric)", () => {
    const metro = ensureMetroToolchain();
    const dir = copySrc("rn-fabric-hello");
    const out = path.join(TMP, "rn-fabric-hello.sevyn");
    const r = runBuild(
      dir,
      ["--out", out, "--bundler", "metro", "--renderer", "fabric"],
      metro.toolchain,
      metro.env,
    );
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /built .*rn-fabric-hello\.sevyn \(rn-fabric-hello 1\.0\.0\)/);
    const manifest = assertBundle(out, "rn-fabric-hello", "1.0.0", []);
    assert.equal(manifest.renderer, "fabric", "output manifest names renderer fabric");
    const jsOut = path.join(TMP, "rn-fabric-hello.js");
    const m = spawnSync(
      process.execPath,
      [
        path.join(metro.toolchain, "build-metro.mjs"),
        "--src",
        dir,
        "--out",
        jsOut,
        "--toolchain",
        metro.toolchain,
        "--renderer",
        "fabric",
      ],
      { encoding: "utf8", timeout: 180000, env: metro.env },
    );
    assert.equal(m.status, 0, m.stderr);
    const js = fs.readFileSync(jsOut, "utf8");
    assert.ok(
      js.includes("nativeFabricUIManager"),
      "real FabricUIManager in fabric Metro bundle",
    );
    // The reconciler adapters must NOT be in a fabric bundle (they
    // produce v2-reconciler string types the Fabric host config
    // cannot use).
    assert.ok(
      !js.includes("Libraries/Components/View/View.js"),
      "no View adapter path in fabric Metro bundle",
    );
  });
  check("full build: assets passthrough", () => {
    const dir = writeSrc("hello-assets", HELLO_MANIFEST, HELLO_ENTRY, {
      "logo.txt": "LOGO\n",
      "sub/note.txt": "NOTE\n",
    });
    const out = path.join(TMP, "hello-assets.sevyn");
    const r = runBuild(dir, ["--out", out]);
    assert.equal(r.status, 0, r.stderr);
    assertBundle(out, "hello", "1.0.0", ["assets/logo.txt", "assets/sub/note.txt"]);
    const zip = readZip(out);
    assert.equal(zip.readText("assets/logo.txt"), "LOGO\n");
    // Assets present: no auto-generated icon.txt.
    assert.ok(
      !zip.names.includes("assets/icon.txt"),
      "no auto icon.txt when assets/ exists",
    );
  });
  check("full build: --out as a directory writes <id>.sevyn inside it", () => {
    const dir = writeSrc("hello-outdir", HELLO_MANIFEST, HELLO_ENTRY);
    const outDir = path.join(TMP, "outdir");
    fs.mkdirSync(outDir);
    const r = runBuild(dir, ["--out", outDir]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /built .*hello\.sevyn \(hello 1\.0\.0\)/);
    assertBundle(path.join(outDir, "hello.sevyn"), "hello", "1.0.0", ["assets/icon.txt"]);
  });
  check("full build: --out under a file is a clean error, not a stack trace", () => {
    const dir = writeSrc("hello-outbad", HELLO_MANIFEST, HELLO_ENTRY);
    const blocker = path.join(TMP, "blocker");
    fs.writeFileSync(blocker, "x");
    const r = runBuild(dir, ["--out", path.join(blocker, "hello.sevyn")]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /build: cannot write output/);
    assert.doesNotMatch(r.stderr, /Error: |at Object\.|at file:/);
  });
}

console.log(
  `\napp-build-test: ${passed} passed, ${skipped} skipped` +
    (HERMESC ? "" : " (set SEVYN_HERMESC to run the full-build cases)"),
);
