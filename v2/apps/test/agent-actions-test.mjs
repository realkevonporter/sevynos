// Typed actions (A3) + consent UX (A4) contract tests.
//
// Pins: (1) declaration ↔ manifest parity — every stock app's
// declareActions catalog matches its make-bundles.py AGENT_BLOCKS
// entry exactly (the daemon disables actions on mismatch);
// (2) the two Settings copies and two Browser copies declare
// identical catalogs; (3) the agent-cli parsers tolerate the
// daemon's key=value lines; (4) the local @sevynos/agent shim
// registers + dispatches + validates; (5) the consent surface
// wiring (AiSidebar poll/buttons, Settings App access mount).
//
// Run: node test/agent-actions-test.mjs   (from v2/apps, node 24)

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const apps = path.resolve(here, "..");
const repo = path.resolve(apps, "..", "..");
const read = (p) => fs.readFileSync(p, "utf8");

let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log("ok - " + name);
}

// --- manifest blocks from make-bundles.py -------------------------
const blocksJson = execFileSync(
  "python3",
  [
    "-c",
    "import importlib.util, json, sys;" +
      "spec = importlib.util.spec_from_file_location('mb', sys.argv[1]);" +
      "mb = importlib.util.module_from_spec(spec); spec.loader.exec_module(mb);" +
      "print(json.dumps(mb.AGENT_BLOCKS))",
    path.join(apps, "make-bundles.py"),
  ],
  { encoding: "utf8" },
);
const BLOCKS = JSON.parse(blocksJson);

// --- declaration extraction from app source -----------------------
function extractCatalog(src) {
  const declStart = src.indexOf("declareActions({");
  assert(declStart >= 0, "declareActions present");
  const decl = src.slice(declStart);
  const description = decl.match(/description:\s*"([^"]+)"/)[1];
  const actions = [];
  const actionRe = /action\("([a-z_]+)", \{/g;
  let m;
  const starts = [];
  while ((m = actionRe.exec(decl)) !== null) starts.push({ name: m[1], at: m.index });
  for (let i = 0; i < starts.length; i++) {
    const chunk = decl.slice(
      starts[i].at,
      i + 1 < starts.length ? starts[i + 1].at : decl.length,
    );
    const params = {};
    const paramRe = /(\w+): param\.(\w+)\(([\s\S]*?)\)(?=,|\n)/g;
    let pm;
    while ((pm = paramRe.exec(chunk)) !== null) {
      const [, pname, ptype, args] = pm;
      const p = { type: ptype };
      if (/required: true/.test(args)) p.required = true;
      const desc = args.match(/describe: "([^"]+)"/);
      if (desc) p.describe = desc[1];
      const max = args.match(/maxLength: (\d+)/);
      if (max) p.maxLength = Number(max[1]);
      const pat = args.match(/pattern: "([^"]+)"/);
      if (pat) p.pattern = pat[1];
      if (ptype === "enum") {
        const arr = args.match(/\[([^\]]*)\]/);
        if (arr) {
          p.values = [...arr[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
        } else {
          // A named const (SETTINGS_SECTIONS): resolve from source.
          const constName = args.match(/^([A-Z_]+)/)[1];
          const constBody = src.match(
            new RegExp("const " + constName + " = \\[([\\s\\S]*?)\\];"),
          )[1];
          p.values = [...constBody.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
        }
      }
      // Key order in the manifest block: type, required, describe,
      // then the rest — rebuild in that order for deepEqual.
      const ordered = { type: p.type };
      if (p.required) ordered.required = true;
      if (p.describe) ordered.describe = p.describe;
      for (const k of ["maxLength", "pattern", "values"]) {
        if (p[k] !== undefined) ordered[k] = p[k];
      }
      params[pname] = ordered;
    }
    const a = {
      name: starts[i].name,
      description: chunk.match(/description: "([^"]+)"/)[1],
      risk: chunk.match(/risk: "(\w+)"/)[1],
      foreground: /foreground: true/.test(chunk),
      params,
    };
    const undo = chunk.match(/undo: "([a-z_]+)"/);
    if (undo) a.undo = undo[1];
    actions.push(a);
  }
  return { sdk: 1, description, actions };
}

const SOURCES = {
  files: ["src/Files.tsx"],
  settings: ["src/settings/Settings.tsx", "src/Settings.tsx"],
  music: ["src/music/Music.tsx"],
  browser: ["src/browser/Browser.tsx", "src/Browser.tsx"],
  terminal: ["src/Terminal.tsx"],
};

for (const [app, files] of Object.entries(SOURCES)) {
  await check(app + " declaration matches manifest agent block", () => {
    for (const f of files) {
      const catalog = extractCatalog(read(path.join(apps, f)));
      assert.deepEqual(catalog, BLOCKS[app], f + " catalog drifted from make-bundles.py");
    }
  });
}

await check("Fabric source manifests carry the same agent blocks", () => {
  for (const app of ["settings", "music", "browser"]) {
    const manifest = JSON.parse(read(path.join(apps, "src", app, "manifest.json")));
    assert.deepEqual(manifest.agent, BLOCKS[app], app + " manifest.json drifted");
  }
});

await check("risk tiers are honest (delete destructive, close/forget sensitive)", () => {
  const risk = (app, name) => BLOCKS[app].actions.find((a) => a.name === name).risk;
  assert.equal(risk("files", "delete_file"), "destructive");
  assert.equal(risk("browser", "close_tab"), "sensitive");
  assert.equal(risk("settings", "forget_wifi_network"), "sensitive");
  assert.equal(risk("terminal", "list_apps"), "routine");
  // No arbitrary-exec action anywhere.
  for (const block of Object.values(BLOCKS)) {
    for (const a of block.actions) {
      assert(!/exec|shell|command/.test(a.name), "no exec action: " + a.name);
    }
  }
});

await check("agent-cli copies are byte-identical", () => {
  const a = read(path.join(apps, "src/agent-cli.ts"));
  assert.equal(read(path.join(apps, "src/settings/agent-cli.ts")), a);
  assert.equal(read(path.join(repo, "v2/shell/src/agent-cli.ts")), a);
});

// --- parsers + shim (node type-stripping imports) -----------------
const cli = await import(path.join(apps, "src/agent-cli.ts"));
const sdk = await import(path.join(repo, "v2/app-build/agent-sdk.js"));

await check("parsePending reads key=value lines with free-text summary", () => {
  const pending = cli.parsePending(
    "PENDING id=c1 app=files action=delete_file risk=destructive god=1 summary=Delete beach.jpg? It goes to Trash.\n" +
      "PENDING id=c2 app=settings action=forget_wifi_network risk=sensitive summary=Forget the Home Wi-Fi network?\n" +
      "pending=2\n",
  );
  assert.equal(pending.length, 2);
  assert.equal(pending[0].summary, "Delete beach.jpg? It goes to Trash.");
  assert.equal(pending[0].god, true);
  assert.equal(pending[1].risk, "sensitive");
});

await check("parsers read daemon JSON lines", () => {
  const pending = cli.parsePending(
    'PENDING {"id":"c9","app":"files","action":"delete_file","risk":"destructive","god":true,"summary":"Delete x.jpg? It goes to Trash."}\npending=1\n',
  );
  assert.equal(pending[0].id, "c9");
  assert.equal(pending[0].god, true);
  const actions = cli.parseActions(
    'ACTION {"app":"music","agent":{"sdk":1,"actions":[{"name":"play","risk":"routine","description":"Play music"}]}}\nactions=1\n',
  );
  assert.deepEqual(actions, [
    { app: "music", name: "play", risk: "routine", description: "Play music", mode: "" },
  ]);
  const grants = cli.parseGrants('GRANT {"app":"files","action":"delete_file","mode":"never"}\n');
  assert.equal(grants[0].mode, "never");
  const memory = cli.parseMemory(
    'MEMORY {"id":"m1","text":"Likes jazz"}\nmemory=on count=1\n',
  );
  assert.equal(memory.enabled, true);
  assert.equal(memory.entries[0].text, "Likes jazz");
});

await check("parseReceipts / parseGrants / parseActions / parseMemory", () => {
  const receipts = cli.parseReceipts(
    "RECEIPT id=r1 app=files action=rename_file risk=routine result=ok summary=Renamed a.jpg to b.jpg\n" +
      "✕ Didn't delete c.jpg — you said no\nreceipts=2\n",
  );
  assert.equal(receipts[0].ok, true);
  assert.equal(receipts[1].ok, false);
  const grants = cli.parseGrants("GRANT app=files action=delete_file mode=never\n");
  assert.deepEqual(grants, [{ app: "files", action: "delete_file", mode: "never", tier: "" }]);
  const actions = cli.parseActions(
    "ACTION app=music name=play risk=routine description=Play music\n",
  );
  assert.equal(actions[0].name, "play");
  const memory = cli.parseMemory("enabled=1\nMEMORY id=m1 text=Posts reels on Fridays\n");
  assert.equal(memory.enabled, true);
  assert.deepEqual(memory.entries, [{ id: "m1", text: "Posts reels on Fridays" }]);
  assert.equal(cli.parseMemory("memory: off\n").enabled, false);
});

await check("SDK registers catalog and validates params", async () => {
  globalThis.Sevyn = {
    appId: "files",
    log: () => {},
    execAsync: async () => "1\nno daemon in test",
  };
  const catalog = sdk.declareActions({
    description: "Test app",
    state: () => ({ open: true }),
    actions: [
      sdk.action("rename_file", {
        description: "Rename a file or folder",
        risk: "routine",
        params: {
          path: sdk.param.path({ required: true, describe: "The file" }),
          newName: sdk.param.string({ required: true, maxLength: 255 }),
        },
        undo: "rename_file",
        run: ({ path: p, newName }) => ({ p, newName }),
      }),
    ],
  });
  assert.equal(catalog.sdk, 1);
  assert.equal(catalog.actions[0].params.path.type, "path");
  const spec = catalog.actions[0];
  assert.deepEqual(
    sdk.__validateParams(spec, { path: "/a", newName: "b" }),
    { path: "/a", newName: "b" },
  );
  assert.throws(() => sdk.__validateParams(spec, { path: "/a" }), /required/);
  assert.throws(
    () => sdk.__validateParams(spec, { path: "/a", newName: "b", extra: 1 }),
    /unknown param/,
  );
  sdk.__stop();
});

// --- consent surface wiring ---------------------------------------
await check("AiSidebar polls pending and answers only via consent verb", () => {
  const s = read(path.join(repo, "v2/shell/src/AiSidebar.tsx"));
  assert(s.includes("agentCommands.pending"), "polls pending");
  assert(s.includes("agentCommands.receipts(10)"), "renders receipts");
  assert(s.includes("agentCommands.consent(item.id, answer)"), "consent verb");
  assert(s.includes("Allow once") && s.includes("Always allow this action"));
  assert(s.includes("confirmingConsent"), "god destructive two-step");
  assert(!s.includes("setInterval("), "setTimeout recursion, no setInterval");
});

await check("Settings AI pane mounts App access in both copies", () => {
  for (const f of ["src/settings/Settings.tsx", "src/Settings.tsx"]) {
    const s = read(path.join(apps, f));
    assert(s.includes("<AgentAccess"), f + " mounts AgentAccess");
  }
  for (const f of ["src/settings/AgentAccess.tsx", "src/agent-access.tsx"]) {
    const s = read(path.join(apps, f));
    assert(s.includes("agentCommands.grant"), f + " writes grants");
    assert(s.includes("agentCommands.memoryEnable"), f + " memory opt-in");
    assert(s.includes('row.risk === "sensitive"'), f + " always only for sensitive");
  }
});

await check("build-app aliases @sevynos/agent to the SDK", () => {
  const s = read(path.join(apps, "build-app.mjs"));
  assert(s.includes('"@sevynos/agent": join(root, "../app-build/agent-sdk.js")'));
});

console.log("agent-actions: " + passed + " checks ok");
