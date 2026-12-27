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
  assert.equal(scene.scene.entities.length, 3);
  assert.equal(scene.scene.entities[0].model, "assets/models/coin.glb");
  assert.equal(scene.scene.entities[0].rigidBody.kind, "dynamic");
  assert.equal(scene.scene.entities[2].rigidBody.kind, "static");
  assert.equal(scene.scene.streaming.cellSize, 16);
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

import {
  GAMED_LOG_PATH,
  cellIdFor,
  debugOverlayQuads,
  defaultComponent,
  editColliderSize,
  editComponentField,
  formatBytes,
  frameSampleSummary,
  gamedLogTailCommand,
  lastErrorLine,
  mergeHotReload,
  parseDaemonStats,
  parseStatOutput,
  profilerLines,
  projectPoint,
  pushFrameSample,
  raycastColliders,
  sceneStats,
  setComponent,
  statKey,
  tailLines,
} from "../src/code/code-lib.ts";

const physicsScene = () =>
  parseSceneJson(
    JSON.stringify({
      name: "main",
      streaming: { cellSize: 16, budgetCells: 25 },
      entities: [
        {
          name: "crate",
          model: "assets/models/crate.glb",
          position: [0, 1, -8],
          material: { metallic: 0.2, roughness: 0.7 },
          rigidBody: { kind: "dynamic", mass: 5 },
          collider: { shape: "box", size: [0.5, 0.5, 0.5], friction: 0.6 },
          joint: { kind: "hinge", target: "post", limitMin: -1, limitMax: 1 },
          lod: { near: 20, far: 60 },
        },
        {
          name: "post",
          position: [2, 1, -8],
          rigidBody: { kind: "static" },
          collider: { shape: "capsule", size: [0.3, 1, 0] },
        },
        { name: "lamp", position: [40, 3, -40], light: { kind: "point", intensity: 9 } },
      ],
    }),
  ).scene;

test("editor upgrades: components parse, round-trip, validate", () => {
  const scene = physicsScene();
  assert.equal(scene.entities[0].rigidBody.mass, 5);
  assert.equal(scene.entities[0].joint.target, "post");
  assert.equal(scene.entities[0].material.metallic, 0.2, "material no longer dropped");
  assert.equal(scene.entities[2].light.intensity, 9, "light no longer dropped");
  const round = parseSceneJson(sceneToJson(scene));
  assert.ok("scene" in round);
  assert.deepEqual(round.scene.entities[0].collider.size, [0.5, 0.5, 0.5]);
  assert.equal(round.scene.streaming.budgetCells, 25);
  assert.ok("error" in parseSceneJson('{"entities":[{"name":"x","position":[0,0,0],"rigidBody":{"kind":"floaty"}}]}'));
  assert.ok("error" in parseSceneJson('{"entities":[{"name":"x","position":[0,0,0],"collider":{"shape":"cone"}}]}'));
  assert.ok("error" in parseSceneJson('{"entities":[{"name":"x","position":[0,0,0],"joint":{"kind":"ball"}}]}'));
  assert.ok("error" in parseSceneJson('{"entities":[{"name":"x","position":[0,0,0],"rigidBody":{"kind":"dynamic","mass":-1}}]}'));
});

test("editor upgrades: component inspector edits clamp + add/remove", () => {
  let scene = physicsScene();
  scene = editComponentField(scene, 0, "rigidBody", "mass", 12);
  assert.equal(scene.entities[0].rigidBody.mass, 12);
  scene = editComponentField(scene, 0, "collider", "restitution", 7);
  assert.equal(scene.entities[0].collider.restitution, 1, "clamped");
  scene = editComponentField(scene, 0, "rigidBody", "kind", "kinematic");
  assert.equal(scene.entities[0].rigidBody.kind, "kinematic");
  scene = editColliderSize(scene, 0, 1, -3);
  assert.equal(scene.entities[0].collider.size[1], 0, "size clamped at 0");
  scene = setComponent(scene, 2, "lod", defaultComponent(scene, 2, "lod"));
  assert.equal(scene.entities[2].lod.far, 90);
  scene = setComponent(scene, 0, "joint", null);
  assert.equal(scene.entities[0].joint, undefined);
  assert.equal(defaultComponent(scene, 0, "joint").target, "post");
  // Editing a missing component is a no-op, not a crash.
  assert.equal(editComponentField(scene, 2, "rigidBody", "mass", 2), scene);
});

test("editor upgrades: cells, scene stats, frame forwarding", () => {
  const p = makeProject("game", "Coin Quest").project;
  const scene = physicsScene();
  assert.equal(cellIdFor(scene, scene.entities[0]), "0,-1");
  assert.equal(cellIdFor(scene, scene.entities[2]), "2,-3");
  const stats = sceneStats(scene);
  assert.deepEqual(
    [stats.entities, stats.models, stats.bodies, stats.dynamicBodies, stats.colliders, stats.joints, stats.cells],
    [3, 1, 2, 1, 2, 1, 2],
  );
  const frame = JSON.parse(
    sceneFrameJson(p, scene, 520, 300, { colliders: true, joints: true, cells: true }),
  );
  assert.equal(frame.meshes[0].rigidBody.kind, "dynamic");
  assert.equal(frame.meshes[0].cell, "0,-1");
  assert.equal(frame.streaming.cellSize, 16);
  assert.ok(frame.quads.length > 2, "debug overlay quads present");
  assert.ok(frame.quads.length <= 4096, "under daemon MAX_QUADS");
  const plain = JSON.parse(sceneFrameJson(p, scene, 520, 300));
  assert.equal(plain.quads.length, 2, "no overlay when toggles off");
});

test("editor upgrades: projection, overlay, raycast probe", () => {
  const center = projectPoint([0, 0.8, -6], 520, 300);
  assert.ok(Math.abs(center[0] - 260) < 2 && Math.abs(center[1] - 150) < 2);
  assert.equal(projectPoint([0, 3, 30], 520, 300), null, "behind camera");
  const scene = physicsScene();
  const quads = debugOverlayQuads(scene, { colliders: true, joints: false, cells: false }, 520, 300);
  assert.ok(quads.length > 20);
  assert.ok(quads.every((q) => q[4] === "#51cf66"));
  const hit = raycastColliders(scene, [0, 1, 9], [0, 0, -1]);
  assert.equal(hit.entity, "crate");
  assert.ok(Math.abs(hit.distance - 16.5) < 0.01);
  assert.equal(raycastColliders(scene, [0, 20, 9], [0, 0, -1]), null);
});

test("editor upgrades: profiler provenance labels", () => {
  assert.equal(parseDaemonStats({ ok: true, models: [] }), null);
  const daemon = parseDaemonStats({
    ok: true,
    stats: { frameMs: 8.25, drawCalls: 42, physicsBodies: 7, physicsStepMs: 1.5, junk: "x" },
  });
  assert.equal(daemon.drawCalls, 42);
  assert.equal(daemon.residentCells, undefined);
  let samples = [];
  for (const ms of [10, 20, 30]) samples = pushFrameSample(samples, ms);
  assert.deepEqual(frameSampleSummary(samples), { avgMs: 20, maxMs: 30, fps: 50 });
  const daemonLines = profilerLines({ daemon, jsSamples: samples, scene: sceneStats(physicsScene()), modelTris: 1200 });
  assert.match(daemonLines[0], /8\.25 ms \(daemon\)/);
  assert.match(daemonLines.join("\n"), /step 1\.50 ms \(daemon\)/);
  const jsLines = profilerLines({ daemon: null, jsSamples: samples, scene: sceneStats(physicsScene()), modelTris: null });
  assert.match(jsLines[0], /JS-measured/);
  assert.match(jsLines.join("\n"), /scene count; step ms needs daemon stats/);
});

test("editor upgrades: stat parse, hot reload merge, daemon log", () => {
  const stats = parseStatOutput("1234\t1700000000\tf\t/data/Projects/x/assets/scenes/main.scene.json\n-1\t0\t?\t/nope\n");
  assert.equal(stats.length, 2);
  assert.equal(statKey(stats[0]), "1234:1700000000");
  assert.equal(statKey(undefined), "");
  const scene = physicsScene();
  assert.equal(mergeHotReload(scene, "post").entityIndex, 1);
  assert.equal(mergeHotReload(scene, "gone").entityIndex, 0);
  assert.equal(GAMED_LOG_PATH, "/data/logs/sevyn-gamed.log");
  assert.equal(
    gamedLogTailCommand(100, 40),
    "sevyn files cat /data/logs/sevyn-gamed.log 61 40",
  );
  assert.equal(gamedLogTailCommand(3, 40), "sevyn files cat /data/logs/sevyn-gamed.log 1 40");
  const log = "GAMED supervisor starting\nframe ok\nsevyn-gamed exited rc=1 after 3s; respawn in 2s\n";
  assert.match(lastErrorLine(log), /exited rc=1/);
  assert.equal(lastErrorLine("all good\n"), null);
  assert.deepEqual(tailLines("a\n\nb\nc\n", 2), ["b", "c"]);
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2.0 KB");
  assert.equal(formatBytes(-1), "missing");
});

// --- Gameplay scripting + shader graph (0.7.0) ---
import {
  SHADER_PRESETS,
  ENGINE_V013_SURFACES,
  adaptiveKnobsLabel,
  applyMaterial,
  attachScript,
  compileShaderGraph,
  gameplayScriptTemplate,
  parseGamedFrameStats,
  previewShaderGraph,
  recommendCeilingTier,
  runGameplayHook,
  validateGameplayScript,
  validateShaderGraph,
  parseSceneJson as parseSceneJson2,
  sceneToJson as sceneToJson2,
} from "../src/code/code-lib.ts";

test("gameplay script template validates and onUpdate runs", () => {
  const source = gameplayScriptTemplate("Patrol Bot");
  const check = validateGameplayScript(source);
  assert.deepEqual(check.errors, []);
  assert.ok(check.hooks.includes("onUpdate"));
  const entity = { name: "Patrol Bot", position: [0, 0, 0] };
  const err = runGameplayHook(source, "onUpdate", {
    entity, dt: 1, time: 1, input: {}, log: () => {},
  });
  assert.equal(err, null);
  assert.ok(entity.position[0] !== 0);
});

test("gameplay script validator rejects network/host access", () => {
  const bad = "export function onUpdate(ctx) { fetch('https://x'); }";
  assert.ok(validateGameplayScript(bad).errors.length > 0);
  assert.match(
    runGameplayHook(bad, "onUpdate", {
      entity: { name: "E", position: [0, 0, 0] },
      dt: 0.1, time: 0, input: {}, log: () => {},
    }),
    /fetch/,
  );
  assert.ok(validateGameplayScript("const x = 1;").errors.length > 0);
});

test("script attachment round-trips through scene JSON", () => {
  const scene = { name: "s", entities: [{ name: "Bot", position: [0, 0, 0] }] };
  const next = attachScript(scene, 0, {
    path: "scripts/bot.ts",
    hooks: ["onStart", "onUpdate"],
  });
  const parsed = parseSceneJson2(sceneToJson2(next));
  assert.equal(parsed.scene.entities[0].script.path, "scripts/bot.ts");
  assert.deepEqual(parsed.scene.entities[0].script.hooks, ["onStart", "onUpdate"]);
});

test("shader presets validate, preview, compile WGSL + material", () => {
  for (const preset of SHADER_PRESETS) {
    assert.deepEqual(validateShaderGraph(preset), [], preset.name);
    const compiled = compileShaderGraph(preset);
    assert.deepEqual(compiled.errors, []);
    assert.match(compiled.wgsl, /fn sevyn_material/);
    assert.ok(compiled.roughness > 0 && compiled.roughness <= 1);
    const preview = previewShaderGraph(preset, [0.5, 0.5], 1);
    assert.ok(preview.every((v) => Number.isFinite(v)));
  }
  const cyclic = {
    name: "bad",
    nodes: [
      { id: "a", kind: "add", inputs: ["b", "b"] },
      { id: "b", kind: "add", inputs: ["a", "a"] },
      { id: "output", kind: "output", inputs: ["a"] },
    ],
  };
  assert.ok(validateShaderGraph(cyclic).some((e) => /cycle/.test(e)));
  const scene = { name: "s", entities: [{ name: "Wall", position: [0, 0, 0] }] };
  const next = applyMaterial(scene, 0, compileShaderGraph(SHADER_PRESETS[0]));
  assert.ok(next.entities[0].material.metallic > 0);
});

test("gamed frame stats parse + adaptive knobs", () => {
  const stats = parseGamedFrameStats({
    ok: true, frameMsEma: 8.33, backend: "Vulkan", device: "GF65",
    software: false, adaptive: true, effectiveQuality: { tier: 2 },
  });
  assert.equal(stats.fps, 120);
  assert.equal(parseGamedFrameStats({ ok: false }), null);
  assert.equal(recommendCeilingTier(8), 2);
  assert.equal(recommendCeilingTier(16), 1);
  assert.equal(recommendCeilingTier(40), 0);
  assert.match(
    adaptiveKnobsLabel({ ceilingTier: 2, adaptive: true, targetFrameMs: 16.7 }, stats),
    /120 fps/,
  );
});

import {
  defaultAnimGraph, validateAnimGraph, evaluateAnimGraph, blendSpaceWeights,
  defaultSequence, sampleSequence, validateSequence,
  placeProbes, probeCoverage, bakeNavGrid, navPath,
  profileFrames, profilerDepthLines,
  validateScriptBindings, defaultScriptStateMachine, stepScriptStateMachine,
  validateScriptStateMachine, sceneBoundsAndColliders,
} from "../src/code/code-lib.ts";

test("0.8.0 animation graph validates, evaluates, blends", () => {
  const graph = defaultAnimGraph();
  assert.deepEqual(validateAnimGraph(graph), []);
  assert.equal(evaluateAnimGraph(graph, "idle", { speed: 1 }).to, "walk");
  assert.equal(evaluateAnimGraph(graph, "walk", { speed: 6 }).to, "run");
  assert.equal(evaluateAnimGraph(graph, "run", { speed: 0 }).to, "walk");
  assert.equal(evaluateAnimGraph(graph, "idle", { attack: 1 }).to, "attack");
  assert.equal(evaluateAnimGraph(graph, "idle", { speed: 0 }), null);
  const weights = blendSpaceWeights(3.85, [[0, "idle"], [2.2, "walk"], [5.5, "run"]]);
  assert.equal(weights.length, 2);
  assert.ok(Math.abs(weights[0].weight + weights[1].weight - 1) < 0.001);
  const broken = { ...graph, entry: "nope" };
  assert.ok(validateAnimGraph(broken).length > 0);
});

test("0.8.0 sequencer samples eased tracks + markers", () => {
  const seq = defaultSequence();
  assert.deepEqual(validateSequence(seq), []);
  assert.equal(sampleSequence(seq, 0)["camera.y"], 15);
  const mid = sampleSequence(seq, 3.2)["camera.y"];
  assert.ok(mid > 2.2 && mid < 6);
  assert.equal(sampleSequence(seq, 6.5)["camera.y"], 7.5);
  assert.equal(sampleSequence(seq, 0)["title.opacity"], 0);
  assert.ok(sampleSequence(seq, 3)["title.opacity"] > 0.9);
});

test("0.8.0 probe placement skips colliders, navmesh paths around walls", () => {
  const colliders = [[-1, -6, 1, 4]]; // wall with a gap at z>4
  const grid = placeProbes([-10, -10, 10, 10], 4, 2.2, colliders);
  assert.ok(grid.probes.length > 10);
  assert.ok(grid.probes.every((p) => !(p.x >= -1 && p.x <= 1 && p.z >= -6 && p.z <= 4)));
  assert.ok(probeCoverage(grid).count === grid.probes.length);
  const nav = bakeNavGrid([-10, -10, 10, 10], 1, colliders);
  const path = navPath(nav, [-6, 0], [6, 0]);
  assert.ok(path && path.length > 12, "path detours through gap: " + (path && path.length));
  const sealed = bakeNavGrid([-10, -10, 10, 10], 1, [[-1, -10, 1, 10]]);
  assert.equal(navPath(sealed, [-6, 0], [6, 0]), null);
  const scene = { name: "s", entities: [
    { name: "A", position: [-6, 0, 0] },
    { name: "Wall", position: [0, 0, -1], collider: { shape: "box", size: [1, 2, 5] } },
    { name: "B", position: [6, 0, 0] },
  ] };
  const derived = sceneBoundsAndColliders(scene);
  assert.equal(derived.colliders.length, 1);
  assert.ok(derived.bounds[2] > 6);
});

test("0.8.0 profiler percentiles, hitches, verdict", () => {
  const samples = [...Array(90).fill(10), ...Array(9).fill(20), 80];
  const p = profileFrames(samples, 16.7);
  assert.equal(p.count, 100);
  assert.equal(p.p50Ms, 10);
  assert.ok(p.p95Ms >= 20);
  assert.equal(p.worstMs, 80);
  assert.equal(p.hitches, 1);
  assert.match(p.verdict, /over/);
  assert.match(profilerDepthLines(samples).join("\n"), /p95/);
  assert.equal(profileFrames([]).verdict, "no samples yet");
});

test("0.8.0 script event bindings + state machine", () => {
  assert.deepEqual(validateScriptBindings(
    [{ entity: "Guard", event: "onEnterZone", handler: "onEnterZone" }], ["Guard"]), []);
  assert.ok(validateScriptBindings(
    [{ entity: "Ghost", event: "onBogus", handler: "9bad" }], ["Guard"]).length >= 3);
  const machine = defaultScriptStateMachine();
  assert.deepEqual(validateScriptStateMachine(machine), []);
  assert.equal(stepScriptStateMachine(machine, "patrol", "onEnterZone"), "chase");
  assert.equal(stepScriptStateMachine(machine, "chase", "onDamage"), "flee");
  assert.equal(stepScriptStateMachine(machine, "patrol", "onDamage"), "patrol");
});

test("0.9.0 shader graph v0.13 nodes: normal/viewDir/dot compile to WGSL", () => {
  const rim = SHADER_PRESETS.find((g) => g.name.includes("v0.13"));
  assert.ok(rim, "v0.13 preset present");
  const compiled = compileShaderGraph(rim);
  assert.deepEqual(compiled.errors, []);
  assert.ok(compiled.wgsl.includes("let n_n = normal;"), compiled.wgsl);
  assert.ok(compiled.wgsl.includes("dot(n_n, n_v)"), compiled.wgsl);
  // Preview: normal(0,1,0) . viewDir(0,0,1) = 0, so rim adds 0
  // and the preview is exactly the base colour.
  const preview = previewShaderGraph(rim);
  assert.ok(Math.abs(preview[0] - 0.1) < 1e-9, preview);
  const bad = { name: "bad", nodes: [
    { id: "n", kind: "normal", inputs: [] },
    { id: "d", kind: "dot", inputs: ["n"] },
    { id: "output", kind: "output", inputs: ["d"] },
  ]};
  assert.ok(validateShaderGraph(bad).some((e) => e.includes("dot")));
  assert.equal(ENGINE_V013_SURFACES.length, 7);
  assert.ok(ENGINE_V013_SURFACES.some((s) => s.id === "virtual-geometry" && s.state === "engine-only"));
});
