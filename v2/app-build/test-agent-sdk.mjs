// Host-side tests for @sevynos/agent (v2/app-build/agent-sdk.js) and
// the app-build agent catalog validation/drift check
// (v2/app-build/build-user-app.mjs).
//
// SDK: catalog serialization (no run handlers), param builders +
// client-side validation, manifest-match gate (mismatch disables
// polling), poll -> run -> base64 result round-trip against a mock
// Sevyn host, __state, typed errors.
// Build: a fake toolchain (stub esbuild + fake hermesc) drives the
// real build-user-app.mjs end to end — a valid agent app builds with
// the catalog in the output manifest; drift / missing block / bad
// schema fail the build by name.
//
// Run: node v2/app-build/test-agent-sdk.mjs
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));
let failures = 0;
function check(name, cond, detail = "") {
  console.log((cond ? "  ok: " : "FAIL: ") + name + (detail ? " " + detail : ""));
  if (!cond) failures += 1;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await sleep(10);
  }
  return fn();
}

// --- mock Sevyn host ---------------------------------------------------
const calls = [];
const results = new Map(); // id -> decoded result object
let actionsReply = null; // string stdout for `agent actions`
let pollQueue = [];
globalThis.Sevyn = {
  appId: "files",
  log() {},
  async execAsync(cmdline) {
    calls.push(cmdline);
    if (!cmdline.startsWith("sevyn "))
      return "ERR only the sevyn command is allowed";
    const rest = cmdline.slice("sevyn ".length);
    if (rest.startsWith("agent actions "))
      return actionsReply === null ? "1\nerror: no catalog\n" : "0\n" + actionsReply;
    if (rest.startsWith("agent poll ")) {
      const req = pollQueue.shift();
      return "0\n" + (req ? JSON.stringify(req) + "\n" : "");
    }
    if (rest.startsWith("agent result ")) {
      const [, , id, b64] = rest.split(" ");
      results.set(id, JSON.parse(Buffer.from(b64, "base64").toString("utf8")));
      return "0\nrecorded\n";
    }
    return "1\nerror: unknown verb\n";
  },
};

const sdk = await import(join(HERE, "agent-sdk.js"));
const { declareActions, action, param, ActionError } = sdk;

// --- param builders ------------------------------------------------------
check("param.string", param.string({ maxLength: 5, required: true }).maxLength === 5);
check("param.enum", param.enum(["a", "b"]).values.join() === "a,b");
check("param.secret sensitive", param.secret().sensitive === true);
check("param.money currency", param.money({ currency: "USD" }).currency === "USD");
for (const [name, fn] of [
  ["enum empty", () => param.enum([])],
  ["enum dup", () => param.enum(["a", "a"])],
  ["number min>max", () => param.number({ min: 2, max: 1 })],
  ["string bad pattern", () => param.string({ pattern: "(" })],
  ["money bad currency", () => param.money({ currency: "dollars" })],
  ["action bad name", () => action("RenameFile", { description: "x", run() {} })],
  ["action system_ name", () => action("system_wipe", { description: "x", run() {} })],
  ["action bad risk", () => action("do_it", { description: "x", risk: "scary", run() {} })],
  ["action no run", () => action("do_it", { description: "x" })],
]) {
  let threw = false;
  try {
    fn();
  } catch (e) {
    threw = e instanceof TypeError;
  }
  check("builder rejects " + name, threw);
}

// --- base64 ---------------------------------------------------------------
for (const s of ["{}", '{"a":"héllo ✓"}', "x".repeat(100)]) {
  check(
    "base64 utf8 roundtrip",
    Buffer.from(sdk.__base64Utf8(s), "base64").toString("utf8") === s,
  );
}

// --- declare + catalog ------------------------------------------------------
const renamed = [];
const catalog = declareActions({
  description: "Files — browse and organize your files.",
  state: () => ({ folder: "/data", signedInAs: "kevon" }),
  pollMs: 5,
  actions: [
    action("rename_file", {
      description: "Rename a file",
      risk: "routine",
      params: {
        path: param.path({ required: true }),
        newName: param.string({ required: true, maxLength: 255 }),
      },
      undo: "rename_file",
      run: ({ path, newName }) => {
        renamed.push([path, newName]);
        return { renamed: newName };
      },
    }),
    action("delete_file", {
      description: "Delete a file (goes to Trash)",
      risk: "destructive",
      params: { path: param.path({ required: true }) },
      run: () => {
        throw new ActionError("not_signed_in", "Files isn't signed in");
      },
    }),
  ],
});
check("catalog sdk", catalog.sdk === 1 && catalog.appId === "files");
check(
  "catalog strips run",
  catalog.actions.every((a) => !("run" in a)) &&
    catalog.actions[0].params.newName.maxLength === 255,
  JSON.stringify(catalog.actions[0]),
);
check("__catalog matches", sdk.__catalog().actions.length === 2);

// Manifest-match gate: catalog reply disagrees on risk -> no polling.
actionsReply =
  JSON.stringify({
    agent: {
      sdk: 1,
      actions: [
        { name: "rename_file", risk: "routine" },
        { name: "delete_file", risk: "routine" }, // tampered down
      ],
    },
  }) + "\n";
// declareActions already fetched once with actionsReply=null (failed);
// redeclare now that the reply is set.
declareActions({
  description: "Files — browse and organize your files.",
  state: () => ({ folder: "/data" }),
  pollMs: 5,
  actions: [
    action("rename_file", {
      description: "Rename a file",
      risk: "routine",
      params: { path: param.path({ required: true }) },
      run: () => ({}),
    }),
    action("delete_file", {
      description: "Delete a file (goes to Trash)",
      risk: "destructive",
      params: { path: param.path({ required: true }) },
      run: () => ({}),
    }),
  ],
});
await sleep(80);
check(
  "mismatch disables polling",
  !calls.some((c) => c.startsWith("sevyn agent poll")),
  calls.join(";"),
);
sdk.__stop();

// Matching catalog -> poll loop runs requests end to end.
calls.length = 0;
results.clear();
// The daemon's framing: ACTION <json> lines + the bare count line
// the CLI leaves after stripping "OK ".
actionsReply =
  'ACTION {"appId":"files","name":"rename_file","risk":"routine"}\n' +
  'ACTION {"appId":"files","name":"delete_file","risk":"destructive"}\n' +
  'ACTION {"appId":"notes","name":"add_note","risk":"routine"}\n' +
  "actions=3\n";
pollQueue = [
  {
    id: "req1",
    action: "rename_file",
    params: { path: "/data/a.txt", newName: "b.txt" },
    consentId: "c1",
  },
  { id: "req2", action: "__state" },
  { id: "req3", action: "rename_file", params: { path: "/data/a.txt" } }, // missing newName
  { id: "req4", action: "rename_file", params: { path: "/x", newName: "y", evil: 1 } },
  { id: "req5", action: "delete_file", params: { path: "/data/a.txt" } },
  { id: "req6", action: "nope", params: {} },
];
declareActions({
  description: "Files — browse and organize your files.",
  state: () => ({ folder: "/data", signedInAs: "kevon" }),
  pollMs: 5,
  actions: [
    action("rename_file", {
      description: "Rename a file",
      risk: "routine",
      params: {
        path: param.path({ required: true }),
        newName: param.string({ required: true, maxLength: 255 }),
      },
      undo: "rename_file",
      run: ({ path, newName }, ctx) => {
        renamed.push([path, newName, ctx.invokedBy, ctx.consentId]);
        return { renamed: newName };
      },
    }),
    action("delete_file", {
      description: "Delete a file (goes to Trash)",
      risk: "destructive",
      params: { path: param.path({ required: true }) },
      run: () => {
        throw new ActionError("not_signed_in", "Files isn't signed in");
      },
    }),
  ],
});
check("poll loop posts all results", await until(() => results.size === 6));
sdk.__stop();
check(
  "rename ran same handler",
  JSON.stringify(renamed[renamed.length - 1]) ===
    JSON.stringify(["/data/a.txt", "b.txt", "agent", "c1"]),
  JSON.stringify(renamed),
);
check("result ok shape", results.get("req1")?.ok === true && results.get("req1")?.result?.renamed === "b.txt");
check("state result", results.get("req2")?.result?.folder === "/data");
check("missing param refused", results.get("req3")?.error?.code === "invalid_params");
check("unknown param refused", results.get("req4")?.error?.code === "invalid_params");
check(
  "typed handler error",
  results.get("req5")?.ok === false && results.get("req5")?.error?.code === "not_signed_in",
);
check("unknown action error", results.get("req6")?.error?.code === "unknown_action");
check(
  "every exec carried the prefix",
  calls.every((c) => c.startsWith("sevyn agent ")),
  calls.join(";"),
);

// --- param validation unit checks -------------------------------------------
const moneyAction = action("gift_coins", {
  description: "Gift coins",
  risk: "destructive",
  params: {
    to: param.user({ required: true }),
    amount: param.money({ required: true }),
    note: param.string({ maxLength: 3 }),
    count: param.number({ min: 1, max: 10 }),
    mode: param.enum(["a", "b"]),
    flag: param.boolean(),
  },
  run: () => ({}),
});
const okParams = sdk.__validateParams(moneyAction, {
  to: "@shan",
  amount: { amount: 550, currency: "USD" },
  count: 3,
  mode: "a",
  flag: true,
});
check("validate ok params", okParams.amount.amount === 550);
for (const [name, params] of [
  ["money shape", { to: "@x", amount: 550 }],
  ["money negative", { to: "@x", amount: { amount: -1, currency: "USD" } }],
  ["number range", { to: "@x", amount: { amount: 1, currency: "USD" }, count: 99 }],
  ["enum value", { to: "@x", amount: { amount: 1, currency: "USD" }, mode: "z" }],
  ["string length", { to: "@x", amount: { amount: 1, currency: "USD" }, note: "long" }],
  ["boolean type", { to: "@x", amount: { amount: 1, currency: "USD" }, flag: "yes" }],
]) {
  let code = null;
  try {
    sdk.__validateParams(moneyAction, params);
  } catch (e) {
    code = e.code;
  }
  check("validate rejects " + name, code === "invalid_params");
}

// --- build-user-app: validation + drift --------------------------------------
// Fake toolchain: stub esbuild (writes the entry to outfile), fake
// hermesc (copies js to the -out path), empty staged files.
const tmp = mkdtempSync(join(tmpdir(), "agent-sdk-test-"));
const toolchain = join(tmp, "toolchain");
mkdirSync(join(toolchain, "node_modules", "@expo", "vector-icons"), {
  recursive: true,
});
writeFileSync(
  join(toolchain, "node_modules", "@expo", "vector-icons", "package.json"),
  JSON.stringify({ name: "@expo/vector-icons", version: "15.1.1" }),
);
mkdirSync(join(toolchain, "node_modules", "esbuild"), { recursive: true });
mkdirSync(join(toolchain, "renderer"), { recursive: true });
mkdirSync(join(toolchain, "stubs"), { recursive: true });
writeFileSync(
  join(toolchain, "node_modules", "esbuild", "package.json"),
  JSON.stringify({ name: "esbuild", type: "module", main: "index.js" }),
);
writeFileSync(
  join(toolchain, "node_modules", "esbuild", "index.js"),
  `import { readFileSync, writeFileSync } from "node:fs";
export async function build(opts) {
  writeFileSync(opts.outfile, readFileSync(opts.entryPoints[0], "utf8"));
}
`,
);
cpSync(join(HERE, "build-user-app.mjs"), join(toolchain, "build-user-app.mjs"));
cpSync(join(HERE, "agent-sdk.js"), join(toolchain, "agent-sdk.js"));
for (const f of [
  "react-native.js",
  "list-scroll.js",
  "host.ts",
  "shell-sdk.js",
  join("renderer", "sevyn-renderer.js"),
  join("renderer", "sevyn-map-view.tsx"),
  join("renderer", "sevyn-web-view.tsx"),
  join("stubs", "legend-list.js"),
  join("stubs", "stub-reanimated.js"),
  join("stubs", "stub-bottom-sheet.js"),
  join("stubs", "stub-gesture-handler.js"),
  join("stubs", "stub-safe-area.js"),
  join("stubs", "stub-screens.js"),
  join("stubs", "stub-svg.js"),
  join("stubs", "stub-skia.js"),
  join("stubs", "stub-expo-blur.js"),
  join("stubs", "stub-multi-slider.js"),
  join("stubs", "expo-font.js"),
]) {
  mkdirSync(dirname(join(toolchain, f)), { recursive: true });
  writeFileSync(join(toolchain, f), "// stub\n");
}
mkdirSync(join(toolchain, "renderer", "maplibre"), { recursive: true });
writeFileSync(join(toolchain, "renderer", "maplibre", "index.tsx"), "// stub\n");
writeFileSync(
  join(toolchain, "hermesc"),
  `#!/bin/sh
out=""
prev=""
for a in "$@"; do if [ "$prev" = "-out" ]; then out="$a"; fi; prev="$a"; last="$a"; done
cp "$last" "$out"
`,
  { mode: 0o755 },
);

const AGENT_BLOCK = {
  sdk: 1,
  description: "Notes — jot things down.",
  actions: [
    {
      name: "add_note",
      description: "Add a note",
      risk: "routine",
      params: { text: { type: "string", required: true, maxLength: 500 } },
    },
    {
      name: "delete_note",
      description: "Delete a note",
      risk: "destructive",
      params: { id: { type: "string", required: true } },
      undo: "add_note",
    },
  ],
};
const ENTRY = `
import { declareActions, action, param } from "@sevynos/agent";
declareActions({
  description: "Notes — jot things down.",
  actions: [
    action("add_note", { description: "Add a note", risk: "routine",
      params: { text: param.string({ required: true, maxLength: 500 }) },
      run: () => ({}) }),
    action("delete_note", { description: "Delete a note", risk: "destructive",
      params: { id: param.string({ required: true }) }, undo: "add_note",
      run: () => ({}) }),
  ],
});
render(null);
`;
function buildApp(name, manifestExtra, entry) {
  const src = join(tmp, name);
  mkdirSync(src, { recursive: true });
  writeFileSync(
    join(src, "manifest.json"),
    JSON.stringify({
      id: "notes",
      name: "Notes",
      version: "1.0.0",
      color: "#123456",
      glyph: "N",
      permissions: ["cli.exec"],
      ...manifestExtra,
    }),
  );
  writeFileSync(join(src, "index.tsx"), entry);
  const out = join(tmp, name + ".sevyn");
  const r = spawnSync(
    process.execPath,
    [
      join(toolchain, "build-user-app.mjs"),
      "--src",
      src,
      "--out",
      out,
      "--toolchain",
      toolchain,
    ],
    { encoding: "utf8" },
  );
  return { r, out };
}
function bundleManifest(bundlePath) {
  const buf = readFileSync(bundlePath);
  let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const method = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.toString("utf8", off + 30, off + 30 + nameLen);
    const dataStart = off + 30 + nameLen + extraLen;
    const data = buf.subarray(dataStart, dataStart + compSize);
    if (name === "manifest.json")
      return JSON.parse(
        (method === 8 ? inflateRawSync(data) : data).toString("utf8"),
      );
    off = dataStart + compSize;
  }
  return null;
}

{
  const { r, out } = buildApp("good", { agent: AGENT_BLOCK }, ENTRY);
  check("agent app builds", r.status === 0, r.stderr);
  const m = r.status === 0 ? bundleManifest(out) : null;
  check(
    "output manifest carries agent catalog",
    m?.agent?.sdk === 1 &&
      m.agent.actions.length === 2 &&
      m.agent.actions[1].undo === "add_note" &&
      m.agent.actions[0].foreground === false,
    JSON.stringify(m?.agent),
  );
}
{
  const { r, out } = buildApp("plain", {}, "render(null);\n");
  check("non-agent app builds", r.status === 0, r.stderr);
  const m = r.status === 0 ? bundleManifest(out) : null;
  check("non-agent manifest has no agent block", m && !("agent" in m));
}
for (const [name, extra, entry, needle] of [
  ["missing-block", {}, ENTRY, "no agent block"],
  [
    "drift-risk",
    {
      agent: {
        ...AGENT_BLOCK,
        actions: AGENT_BLOCK.actions.map((a) =>
          a.name === "delete_note" ? { ...a, risk: "routine" } : a,
        ),
      },
    },
    ENTRY,
    "drift",
  ],
  [
    "drift-extra",
    {
      agent: {
        ...AGENT_BLOCK,
        actions: [
          ...AGENT_BLOCK.actions,
          { name: "share_note", description: "Share", risk: "sensitive", params: {} },
        ],
      },
    },
    ENTRY,
    "drift",
  ],
  ["manifest-only", { agent: AGENT_BLOCK }, "render(null);\n", "never imports"],
  [
    "bad-undo",
    {
      agent: {
        ...AGENT_BLOCK,
        actions: AGENT_BLOCK.actions.map((a) =>
          a.name === "delete_note" ? { ...a, undo: "restore_note" } : a,
        ),
      },
    },
    ENTRY,
    "undo",
  ],
  [
    "bad-risk",
    {
      agent: {
        ...AGENT_BLOCK,
        actions: AGENT_BLOCK.actions.map((a) =>
          a.name === "add_note" ? { ...a, risk: "scary" } : a,
        ),
      },
    },
    ENTRY,
    "risk must be",
  ],
  [
    "system-action",
    {
      agent: {
        ...AGENT_BLOCK,
        actions: [
          ...AGENT_BLOCK.actions,
          { name: "system_wipe", description: "Wipe", risk: "destructive", params: {} },
        ],
      },
    },
    ENTRY,
    "reserved system_",
  ],
  [
    "bad-param-type",
    {
      agent: {
        ...AGENT_BLOCK,
        actions: AGENT_BLOCK.actions.map((a) =>
          a.name === "add_note"
            ? { ...a, params: { text: { type: "blob" } } }
            : a,
        ),
      },
    },
    ENTRY,
    "type must be one of",
  ],
  [
    "bad-sdk",
    { agent: { ...AGENT_BLOCK, sdk: 2 } },
    ENTRY,
    "agent.sdk must be 1",
  ],
]) {
  const { r } = buildApp(name, extra, entry);
  check(
    "build rejects " + name,
    r.status !== 0 && (r.stderr + r.stdout).includes(needle),
    (r.stderr || "").trim().slice(0, 160),
  );
}
check("fake toolchain hermesc staged", existsSync(join(toolchain, "hermesc")));

console.log(failures ? `FAILURES ${failures}` : "all agent-sdk checks pass");
process.exit(failures ? 1 : 0);
