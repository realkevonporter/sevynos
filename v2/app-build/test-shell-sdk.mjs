// Host-side tests for @sevynos/shell (v2/app-build/shell-sdk.js).
//
// The regression this pins: the SDK used to call
// Sevyn.exec("app list --raw") without the "sevyn" prefix, and the
// host refuses any cmdline whose first token is not "sevyn" — so
// useApps() silently returned [] and launchApp() did nothing on
// device (2026-12-18 custom-dock failure). Every CLI call must
// carry the prefix, and the raw app list must parse into full app
// objects (color/glyph/kind/slot/bundle icons), not id/name only.
//
// Run: node v2/app-build/test-shell-sdk.mjs
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
let failures = 0;
function check(name, cond, detail = "") {
  console.log((cond ? "  ok: " : "FAIL: ") + name + " " + detail);
  if (!cond) failures += 1;
}

// Load the SDK source with a stub React (hooks are not exercised
// here; the pure helpers and CLI routing are) and a recording
// Sevyn host global that mimics the real host's prefix rule.
const src = readFileSync(join(HERE, "shell-sdk.js"), "utf8");
const calls = [];
globalThis.Sevyn = {
  exec(cmdline) {
    calls.push(cmdline);
    if (!cmdline.startsWith("sevyn ")) {
      return "ERR only the sevyn command is allowed";
    }
    if (cmdline === "sevyn app list --raw") {
      return (
        "0\n" +
        "files|Files|1.0.0|#3b82f6|F|system=1|protected=0|single=0|" +
        "perms=cli.exec|build=3|key=-|kind=app|slot=-|" +
        "iconLight=/var/lib/sevyn/apps/files/assets/icon-light.png|" +
        "iconDark=/var/lib/sevyn/apps/files/assets/icon-dark.png\n" +
        "my-dock|My Dock|0.1.0|#5B5BD6|M|system=0|protected=0|single=1|" +
        "perms=status.read,cli.exec|build=1|key=abc|kind=shell-component|slot=dock\n"
      );
    }
    if (cmdline.startsWith("sevyn app launch ")) return "0\nlaunched\n";
    if (cmdline === "sevyn shell component open control-center") {
      return "0\nopen control-center\n";
    }
    return "1\nerror: unknown verb\n";
  },
  launchApp() {
    return false; // force the CLI fallback path
  },
  getStatus() {
    return {};
  },
  onStatus() {},
};
const ReactStub = {
  useState: (init) => [typeof init === "function" ? init() : init, () => {}],
  useEffect: () => {},
};
globalThis.__ReactStub = ReactStub;
const sdk = await import(
  "data:text/javascript," +
    encodeURIComponent(
      src.replace(
        'import * as React from "react";',
        "const React = globalThis.__ReactStub;",
      ),
    )
).catch(async () => {
  // data: URL import of a module with top-level exports works in
  // Node >= 20; fall back to a temp file if not.
  const { writeFileSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "shell-sdk-test-"));
  const file = join(dir, "shell-sdk.mjs");
  writeFileSync(
    file,
    src.replace(
      'import * as React from "react";',
      "const React = globalThis.__ReactStub;",
    ),
  );
  return import(file);
});
check("slots exclude lock", !sdk.SHELL_SLOTS.includes("lock"));
check("slots include dock", sdk.SHELL_SLOTS.includes("dock"));

const apps = sdk.parseAppList(globalThis.Sevyn.exec("sevyn app list --raw").slice(2));
check("parse two apps", apps.length === 2, JSON.stringify(apps));
check(
  "parse full fields",
  apps[0].color === "#3b82f6" &&
    apps[0].glyph === "F" &&
    apps[0].system === true &&
    apps[0].singleInstance === false &&
    apps[0].iconLight.endsWith("icon-light.png") &&
    apps[0].iconDark.endsWith("icon-dark.png"),
  JSON.stringify(apps[0]),
);
check(
  "parse shell component kind/slot",
  apps[1].kind === "shell-component" && apps[1].slot === "dock",
  JSON.stringify(apps[1]),
);
check("parse empty", sdk.parseAppList("").length === 0);
check("parse garbage", sdk.parseAppList("nope\n").length === 0);

calls.length = 0;
const out = sdk.cli("app list --raw");
check("cli prefixes sevyn", calls[0] === "sevyn app list --raw", calls[0]);
check("cli returns stdout", out.includes("files|Files"), out.slice(0, 40));
check("cli failure is empty", sdk.cli("bogus verb") === "");

calls.length = 0;
check("launchApp via CLI", sdk.launchApp("files") === true);
check(
  "launchApp prefixes sevyn",
  calls.every((c) => c.startsWith("sevyn ")),
  calls.join(";"),
);
check("openControlCenter", sdk.openControlCenter() === true);
check(
  "every exec carried the prefix",
  calls.every((c) => c.startsWith("sevyn ")),
  calls.join(";"),
);

console.log(failures ? `FAILURES ${failures}` : "all shell-sdk checks pass");
process.exit(failures ? 1 : 0);
