// Sevyn Code lib tests — run: node --test test/code-lib-test.mjs (from v2/apps)
// Imports the TS lib directly (Node 24 type stripping; code-lib.ts
// uses erasable syntax only).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TEMPLATES,
  slugifyAppId,
  validateAppId,
  makeProject,
  buildCommand,
  installCommand,
  runCommand,
  mkdirCommand,
  sanitizePrompt,
  aiAskCommand,
  aiPromptFor,
  terminalCommand,
  parseProblems,
  problemCounts,
  appendLog,
  stepStatus,
  MAX_LOG_ENTRIES,
} from "../src/code/code-lib.ts";

test("slugifyAppId normalizes names", () => {
  assert.equal(slugifyAppId("My Cool App!"), "my-cool-app");
  assert.equal(slugifyAppId("  Hello   World  "), "hello-world");
  assert.equal(slugifyAppId("!!!"), "");
  assert.equal(slugifyAppId("App 2 Go"), "app-2-go");
});

test("validateAppId rejects reserved and malformed ids", () => {
  assert.equal(validateAppId("hello"), null);
  assert.match(validateAppId(""), /name/);
  assert.match(validateAppId("terminal"), /system app/);
  assert.match(validateAppId("shell"), /system app/);
  assert.match(validateAppId("9lives"), /start with a letter/);
  assert.match(validateAppId("a"), /too short/);
  assert.match(validateAppId("Bad_Id"), /lowercase/);
});

test("every template generates manifest + RN entry + README", () => {
  for (const t of TEMPLATES) {
    const r = makeProject(t.id, "Demo App");
    assert.ok("project" in r, t.id);
    const p = r.project;
    assert.equal(p.id, "demo-app");
    assert.equal(p.dir, "/data/Projects/demo-app");
    assert.equal(p.bundlePath, "/data/Projects/demo-app.sevyn");
    assert.deepEqual(
      p.files.map((f) => f.path),
      t.id === "game"
        ? ["manifest.json", "index.tsx", "assets/scenes/main.scene.json", "README.md"]
        : ["manifest.json", "index.tsx", "README.md"],
    );
    const manifest = JSON.parse(p.files[0].content);
    assert.equal(manifest.id, "demo-app");
    assert.equal(manifest.name, "Demo App");
    assert.equal(manifest.renderer, "fabric");
    assert.equal(manifest.version, "0.1.0");
    assert.match(p.files[1].content, /registerComponent\("demo-app"/);
    assert.match(p.files[1].content, /from "react-native"/);
    assert.match(p.files[p.files.length - 1].content, /sevyn app build/);
  }
});

test("templates differ in entry content", () => {
  const hello = makeProject("hello", "Demo").project.files[1].content;
  const counter = makeProject("counter", "Demo").project.files[1].content;
  const list = makeProject("list", "Demo").project.files[1].content;
  assert.match(hello, /Hello, SevynOS/);
  assert.match(counter, /useState\(0\)/);
  assert.match(list, /TextInput/);
});

test("makeProject refuses empty and reserved names", () => {
  assert.ok("error" in makeProject("hello", "   "));
  assert.ok("error" in makeProject("hello", "Terminal"));
  assert.ok("error" in makeProject("hello", "!!!"));
});

test("CLI command lines are exact", () => {
  const p = makeProject("hello", "Hello").project;
  assert.equal(
    buildCommand(p),
    "sevyn app build /data/Projects/hello --out /data/Projects/hello.sevyn",
  );
  assert.equal(installCommand(p), "sevyn app install /data/Projects/hello.sevyn");
  assert.equal(runCommand(p), "sevyn app run hello");
  assert.equal(mkdirCommand(p.dir), "sevyn files mkdir /data/Projects/hello");
});

test("sanitizePrompt strips shell metacharacters and flattens", () => {
  assert.equal(sanitizePrompt('a; rm -rf / "x" $(y)\nnext'), "a rm -rf / x y next");
  assert.equal(aiAskCommand("  "), null);
  assert.equal(aiAskCommand("explain hooks"), "sevyn ai ask explain hooks");
  assert.match(aiPromptFor("fix", "index.tsx:3 error"), /Fix this/);
  assert.match(aiPromptFor("generate", "a timer"), /Generate/);
  assert.match(aiPromptFor("explain", "useState"), /Explain/);
});

test("terminal accepts sevyn commands, refuses shell syntax", () => {
  assert.deepEqual(terminalCommand("app run hello"), {
    command: "sevyn app run hello",
  });
  assert.deepEqual(terminalCommand("sevyn code status"), {
    command: "sevyn code status",
  });
  assert.deepEqual(terminalCommand("files list /data/Projects"), {
    command: "sevyn files list /data/Projects",
  });
  for (const bad of [
    "app run hello; rm -rf /",
    "cat /etc/passwd | grep root",
    "echo $(whoami)",
    "files list /data > out.txt",
    "",
    "sevyn",
  ]) {
    assert.ok("error" in terminalCommand(bad), bad);
  }
});

test("parseProblems extracts located and unlocated problems", () => {
  const out = [
    "building hello…",
    "index.tsx:12:5 error: Unexpected token",
    "manifest.json:3 warning: missing glyph",
    "build: failed to compile",
    "done",
  ].join("\n");
  const problems = parseProblems(out);
  assert.equal(problems.length, 3);
  assert.deepEqual(problems[0], {
    severity: "error",
    file: "index.tsx",
    line: 12,
    column: 5,
    message: "error: Unexpected token",
  });
  assert.equal(problems[1].severity, "warning");
  assert.equal(problems[1].column, null);
  assert.equal(problems[2].file, null);
  assert.deepEqual(problemCounts(problems), { errors: 2, warnings: 1 });
  assert.deepEqual(parseProblems("all good\ninstalled hello"), []);
  assert.deepEqual(parseProblems(""), []);
});

test("appendLog caps at MAX_LOG_ENTRIES, newest kept", () => {
  let entries = [];
  for (let i = 0; i < MAX_LOG_ENTRIES + 5; i++) {
    entries = appendLog(entries, { kind: "out", text: "line " + i });
  }
  assert.equal(entries.length, MAX_LOG_ENTRIES);
  assert.equal(entries[0].text, "line 5");
  assert.equal(entries[entries.length - 1].text, "line " + (MAX_LOG_ENTRIES + 4));
});

test("stepStatus wording", () => {
  assert.equal(stepStatus("build", 0), "Build succeeded");
  assert.equal(stepStatus("run", 2), "Run failed (exit 2)");
  assert.equal(stepStatus("publish", 0), "Publish succeeded");
});

import {
  utf8ToBase64,
  writeFileCommands,
  parseTabId,
  workbenchUrl,
  launchCommand,
  logsCommand,
  parseFileList,
} from "../src/code/code-lib.ts";
test("0.2.0 base64 + write commands", () => {
  assert.equal(utf8ToBase64("hello"), "aGVsbG8=");
  assert.equal(Buffer.from(utf8ToBase64("héllo </>"), "base64").toString(), "héllo </>");
  const cmds = writeFileCommands("/data/Projects/x/index.tsx", "x".repeat(9000));
  assert.match(cmds[0], /^sevyn files write-base64 /);
  assert.match(cmds[1], /^sevyn files append-base64 /);
});
test("0.2.0 workbench/launch/logs", () => {
  const p = makeProject("hello", "Demo").project;
  assert.equal(
    workbenchUrl(p),
    "http://127.0.0.1:8080/?folder=%2Fdata%2FProjects%2Fdemo",
  );
  assert.equal(parseTabId('{"tab":{"id":"tab-3"}}'), "tab-3");
  assert.equal(parseTabId("nope"), null);
  assert.equal(launchCommand(p), "sevyn app launch demo");
  assert.equal(logsCommand(p), "sevyn app logs demo");
  assert.deepEqual(parseFileList("demo\nhello.sevyn\n"), ["demo", "hello.sevyn"]);
});

import { closeWorkbenchCommand, openWorkbenchCommand } from "../src/code/code-lib.ts";
test("0.3.0 single reused workbench tab", () => {
  const p = makeProject("hello", "Demo").project;
  assert.equal(
    openWorkbenchCommand(p),
    'sevyn web open-tab "http://127.0.0.1:8080/?folder=%2Fdata%2FProjects%2Fdemo"',
  );
  assert.equal(closeWorkbenchCommand("tab-3"), 'sevyn web close-tab "tab-3"');
  assert.equal(closeWorkbenchCommand('tab-"x'), 'sevyn web close-tab "tab-x"');
});
test("0.3.0 fallback editor save writes real file", () => {
  const cmds = writeFileCommands(
    "/data/Projects/demo/index.tsx",
    "export const x = 1;\n",
  );
  assert.equal(cmds.length, 1);
  const b64 = cmds[0].split(" ").pop();
  assert.equal(Buffer.from(b64, "base64").toString(), "export const x = 1;\n");
  const empty = writeFileCommands("/data/Projects/demo/index.tsx", "");
  assert.match(
    empty[0],
    /^sevyn files write-base64 \/data\/Projects\/demo\/index\.tsx ?$/,
  );
});

import {
  assetKind,
  cookCommand,
  editSceneEntity,
  importAssetCommand,
  newViewer,
  parseSceneJson,
  sceneFrameJson,
  sceneToJson,
  validateAssetPath,
  viewerFrameJson,
} from "../src/code/code-lib.ts";

test("0.4.0 game template: permissions, scene, engine entry", () => {
  const p = makeProject("game", "Coin Quest").project;
  const manifest = JSON.parse(p.files[0].content);
  assert.deepEqual(manifest.permissions, ["game", "gamepad", "cli.exec"]);
  assert.match(p.files[1].content, /SevynGameView/);
  assert.match(p.files[1].content, /@sevynos\/game-engine/);
  assert.match(p.files[1].content, /modelAssetPath\("coin-quest", "coin\.glb"\)/);
  const scene = parseSceneJson(p.files[2].content);
  assert.ok("scene" in scene);
  assert.equal(scene.scene.entities.length, 2);
  assert.equal(scene.scene.entities[0].model, "assets/models/coin.glb");
});

test("0.4.0 asset browser: kinds, validation, import, cook", () => {
  const p = makeProject("game", "Coin Quest").project;
  assert.equal(assetKind("a/b.glb"), "model");
  assert.equal(assetKind("a/b.PNG"), "texture");
  assert.equal(assetKind("a/main.scene.json"), "scene");
  assert.equal(validateAssetPath(p, p.dir + "/assets/models/coin.glb"), null);
  assert.match(validateAssetPath(p, "/etc/passwd.glb"), /inside the project/);
  assert.match(validateAssetPath(p, p.dir + "/../secret.glb"), /\.\./);
  const imp = importAssetCommand(p, "/data/Downloads/rock.glb");
  assert.equal(imp.dest, p.dir + "/assets/models/rock.glb");
  assert.equal(imp.command, "sevyn files copy /data/Downloads/rock.glb " + imp.dest);
  assert.ok("error" in importAssetCommand(p, "relative.glb"));
  assert.equal(
    cookCommand(p, [p.dir + "/assets/models/coin.glb"]),
    "sevyn game cook " + p.dir + "/assets/models/coin.glb --out " + p.dir,
  );
});

test("0.4.0 model viewer + scene inspector + play frame", () => {
  const p = makeProject("game", "Coin Quest").project;
  const viewer = newViewer(p.dir + "/assets/models/coin.glb");
  const frame = JSON.parse(viewerFrameJson(viewer, 520, 300));
  assert.equal(frame.meshes[0].model, p.dir + "/assets/models/coin.glb");
  assert.equal(frame.camera3d.fov, 50);
  const wire = JSON.parse(viewerFrameJson({ ...viewer, wireframe: true }, 520, 300));
  assert.equal(wire.meshes[0].wireframe, true);
  const scene = parseSceneJson(
    JSON.stringify({
      name: "main",
      entities: [
        { name: "coin", model: "assets/models/coin.glb", position: [0, 0.9, -8] },
      ],
    }),
  ).scene;
  const edited = editSceneEntity(scene, 0, "x", 2.2);
  assert.equal(edited.entities[0].position[0], 2.2);
  assert.equal(scene.entities[0].position[0], 0, "immutable edit");
  assert.equal(editSceneEntity(scene, 0, "scale", 0).entities[0].scale, 0.01);
  const play = JSON.parse(sceneFrameJson(p, edited, 520, 300));
  assert.equal(play.meshes[0].model, p.dir + "/assets/models/coin.glb");
  assert.deepEqual(play.meshes[0].pos, [2.2, 0.9, -8]);
  assert.ok("scene" in parseSceneJson(sceneToJson(edited)));
  assert.ok("error" in parseSceneJson('{"entities":[{"name":"x","scale":-1}]}'));
});

import {
  addEntity,
  animationPreviewFrameJson,
  duplicateEntity,
  exportCommands,
  gizmoApply,
  hierarchyRows,
  historyPush,
  historyRedo,
  historyUndo,
  newHistory,
  removeEntity,
  reparentEntity,
} from "../src/code/code-lib.ts";

test("0.5.0 full editor: hierarchy, gizmos, undo/redo, export", () => {
  const p = makeProject("game", "Coin Quest").project;
  let scene = parseSceneJson(
    JSON.stringify({
      name: "main",
      entities: [
        { name: "root", position: [0, 0, -8] },
        {
          name: "coin",
          model: "assets/models/coin.glb",
          position: [0, 1, -8],
          parent: "root",
          animation: { clip: "run" },
        },
        { name: "lamp", position: [2, 3, -8], light: { kind: "point" } },
      ],
    }),
  ).scene;
  assert.deepEqual(
    hierarchyRows(scene).map((r) => [r.name, r.depth]),
    [
      ["root", 0],
      ["coin", 1],
      ["lamp", 0],
    ],
  );
  assert.ok("error" in reparentEntity(scene, 0, "coin"), "cycle refused");
  scene = reparentEntity(scene, 2, "root").scene;
  assert.equal(hierarchyRows(scene).length, 3);
  scene = gizmoApply(scene, 1, "move", "x", 0.5);
  assert.equal(scene.entities[1].position[0], 0.5);
  scene = gizmoApply(scene, 1, "rotate", "y", 0.2);
  assert.equal(scene.entities[1].rotationY, 0.2);
  scene = gizmoApply(scene, 1, "scale", "x", 0.1);
  assert.ok(Math.abs(scene.entities[1].scale - 1.1) < 1e-9);
  let history = newHistory(scene);
  const added = addEntity(scene, { model: "assets/models/coin.glb" });
  history = historyPush(history, added);
  assert.equal(history.present.entities.length, 4);
  history = historyUndo(history);
  assert.equal(history.present.entities.length, 3);
  history = historyRedo(history);
  assert.equal(history.present.entities.length, 4);
  const dup = duplicateEntity(scene, 1);
  assert.equal(dup.entities[2].name, "coin-copy");
  const removed = removeEntity(scene, 0);
  assert.equal(removed.entities.find((e) => e.name === "coin").parent, undefined);
  const viewer = newViewer(p.dir + "/assets/models/runner.glb");
  const preview = JSON.parse(animationPreviewFrameJson(viewer, "run", 0.3, 520, 300));
  assert.equal(preview.meshes[0].anim.clip, "run");
  assert.equal(preview.lights.sun.shadow, true);
  const play = JSON.parse(sceneFrameJson(p, scene, 520, 300));
  assert.equal(play.lights.sun.shadow, true);
  assert.deepEqual(exportCommands(p, [p.dir + "/assets/models/coin.glb"]), [
    "sevyn game cook " + p.dir + "/assets/models/coin.glb --out " + p.dir,
    "sevyn app build " + p.dir + " --out " + p.bundlePath,
    "sevyn app verify " + p.bundlePath,
  ]);
});
