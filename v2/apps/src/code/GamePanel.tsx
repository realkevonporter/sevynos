// Sevyn Code — Game panel (engine completion, 2026-12-25).
// Full editor: hierarchy tree, transform gizmos, component
// inspector, undo/redo, animation preview, play-in-editor
// live reload, one-click .sevyn export.
//
// Asset browser (list/import/validate/cook via `sevyn game
// cook`), glTF model viewer (orbit/zoom/wireframe on the wgpu
// SevynGameView surface, material stats from the daemon reply),
// scene inspector (entities/transforms edited + saved as scene
// JSON), and play-in-editor (scene rendered live on the same
// surface). Honest errors throughout: no wgpu adapter, missing
// model, or failed cook all say so — nothing is faked.
//
// Physics/streaming pass: hot reload (scene file stat poll +
// manual reload, selection preserved), profiler panel (daemon
// `stats` when the reply carries it, else JS-measured frame
// time + scene counts, labeled), visual debugging toggles
// (collider wireframes / joint anchors / streaming cell bounds
// projected into the play frame + a JS raycast probe), daemon
// crash/log panel (/data/logs/sevyn-gamed.log tail + last
// error), RigidBody/Collider/Joint/LOD inspector fields, and
// asset sizes in the browser (model preview is the viewer;
// texture/sound rows show kind + size, no fake thumbnails).

import * as React from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SevynGameView } from "sevyn-game-view";
import { typeStyle } from "./theme";
import type { ModeColors } from "./theme";
import {
  GAME_ASSET_DIRS,
  GAMED_LOG_PATH,
  NO_DEBUG,
  PLAY_CAMERA,
  addEntity,
  animationPreviewFrameJson,
  assetKind,
  cellIdFor,
  defaultComponent,
  duplicateEntity,
  editColliderSize,
  editComponentField,
  exportCommands,
  formatBytes,
  gizmoApply,
  hierarchyRows,
  historyPush,
  historyRedo,
  historyUndo,
  mergeHotReload,
  newHistory,
  SHADER_PRESETS,
  adaptiveKnobsLabel,
  applyMaterial,
  attachScript,
  compileShaderGraph,
  gameplayScriptTemplate,
  parseDaemonStats,
  parseGamedFrameStats,
  previewShaderGraph,
  profilerLines,
  recommendCeilingTier,
  runGameplayHook,
  validateGameplayScript,
  pushFrameSample,
  raycastColliders,
  removeEntity,
  scenePath,
  sceneStats,
  setComponent,
  statKey,
  statManyCommand,
  tailLines,
  catCommand,
  cookCommand,
  editSceneEntity,
  gamedLogLinesCommand,
  gamedLogTailCommand,
  importAssetCommand,
  isModelPath,
  lastErrorLine,
  listCommand,
  mkdirCommand,
  newViewer,
  parseFileList,
  parseSceneJson,
  parseStatOutput,
  sceneFrameJson,
  sceneToJson,
  validateAssetPath,
  viewerFrameJson,
  bakeNavGrid,
  blendSpaceWeights,
  defaultAnimGraph,
  defaultScriptStateMachine,
  defaultSequence,
  evaluateAnimGraph,
  navPath,
  placeProbes,
  probeCoverage,
  profilerDepthLines,
  sampleSequence,
  sceneBoundsAndColliders,
  stepScriptStateMachine,
  validateAnimGraph,
  validateScriptBindings,
  validateScriptStateMachine,
  validateSequence,
  writeFileCommands,
} from "./code-lib";
import type {
  ComponentName,
  DaemonStats,
  DebugToggles,
  EditorHistory,
  GizmoMode,
  Project,
  SceneFile,
  ViewerState,
} from "./code-lib";

interface ModelStats {
  path: string;
  tris: number;
  verts: number;
  meshes: number;
  materials: { mesh: string; material: string; tris: number; texture: boolean }[];
  textures: number;
  nodes: number;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  warnings: string[];
  clips?: string[];
  skins?: number;
  joints?: number;
  hasLights?: boolean;
}

const SURFACE_ID = 2;
const VIEW_W = 520;
const VIEW_H = 300;

function SmallButton(props: {
  label: string;
  onPress: () => void;
  colors: ModeColors;
  accentFill: string;
  active?: boolean;
}): React.ReactElement {
  const c = props.colors;
  return (
    <Pressable
      accessibilityLabel={props.label}
      onPress={props.onPress}
      style={{
        backgroundColor: props.active ? props.accentFill : c.elevated,
        borderWidth: 1,
        borderColor: props.active ? props.accentFill : c.border,
        borderRadius: 7,
        paddingTop: 5,
        paddingBottom: 5,
        paddingLeft: 10,
        paddingRight: 10,
        marginRight: 6,
        marginBottom: 6,
      }}
    >
      <Text
        style={{
          ...typeStyle("caption"),
          color: props.active ? "#FFFFFF" : c.textPrimary,
          fontWeight: "bold",
        }}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

export function GamePanel(props: {
  project: Project;
  colors: ModeColors;
  accentFill: string;
  exec: (command: string) => Promise<{ code: number; out: string }>;
  log: (kind: "cmd" | "out" | "err" | "note", text: string) => void;
}): React.ReactElement {
  const c = props.colors;
  const project = props.project;
  const [assets, setAssets] = React.useState<string[]>([]);
  const [selectedAsset, setSelectedAsset] = React.useState<string>("");
  const [importPath, setImportPath] = React.useState("");
  const [viewer, setViewer] = React.useState<ViewerState | null>(null);
  const [stats, setStats] = React.useState<ModelStats | null>(null);
  const [surfaceLabel, setSurfaceLabel] = React.useState(
    "Open a model to render it on the wgpu surface.",
  );
  const [scene, setScene] = React.useState<SceneFile | null>(null);
  const [sceneError, setSceneError] = React.useState<string | null>(null);
  const [entityIndex, setEntityIndex] = React.useState(0);
  const [playing, setPlaying] = React.useState(false);
  const [history, setHistory] = React.useState<EditorHistory | null>(null);
  const [gizmoMode, setGizmoMode] = React.useState<GizmoMode>("move");
  const [animClip, setAnimClip] = React.useState<string>("");
  const [animTime, setAnimTime] = React.useState(0);
  const [animPlaying, setAnimPlaying] = React.useState(false);
  const [debug, setDebug] = React.useState<DebugToggles>(NO_DEBUG);
  const [hotReload, setHotReload] = React.useState(true);
  const [reloadNote, setReloadNote] = React.useState<string>("");
  const [jsSamples, setJsSamples] = React.useState<number[]>([]);
  const [daemonStats, setDaemonStats] = React.useState<DaemonStats | null>(null);
  const [lastRenderError, setLastRenderError] = React.useState<string | null>(null);
  const [gamedLog, setGamedLog] = React.useState<string[]>([]);
  const [gamedLogError, setGamedLogError] = React.useState<string | null>(null);
  const [assetSizes, setAssetSizes] = React.useState<Record<string, number>>({});
  const [shaderPreset, setShaderPreset] = React.useState(0);
  const [scriptNote, setScriptNote] = React.useState("");
  const [ceilingTier, setCeilingTier] = React.useState(1);
  const [adaptiveWalk, setAdaptiveWalk] = React.useState(true);
  const [animState, setAnimState] = React.useState("idle");
  const [animSpeed, setAnimSpeed] = React.useState(0);
  const [seqTime, setSeqTime] = React.useState(0);
  const [probeSpacing, setProbeSpacing] = React.useState(6);
  const [scriptState, setScriptState] = React.useState("patrol");
  const sceneStatKeyRef = React.useRef<string>("");
  const entityNameRef = React.useRef<string | null>(null);
  const applyScene = React.useCallback((next: SceneFile) => {
    setScene(next);
    setHistory((h) => (h === null ? newHistory(next) : historyPush(h, next)));
  }, []);
  const framedModelRef = React.useRef<string>("");

  const refreshAssets = React.useCallback(async (): Promise<void> => {
    const found: string[] = [];
    for (const dir of GAME_ASSET_DIRS) {
      const r = await props.exec(listCommand(project.dir + "/" + dir));
      if (r.code === 0) {
        for (const name of parseFileList(r.out)) {
          if (name.includes(".")) found.push(project.dir + "/" + dir + "/" + name);
        }
      }
    }
    setAssets(found);
    if (found.length > 0) {
      const sized = await props.exec(statManyCommand(found));
      if (sized.code === 0) {
        const sizes: Record<string, number> = {};
        for (const entry of parseStatOutput(sized.out)) sizes[entry.path] = entry.size;
        setAssetSizes(sizes);
      }
    }
    props.log(
      "note",
      found.length > 0
        ? "Assets: " + found.length + " in " + project.dir + "/assets"
        : "No assets yet in " + project.dir + "/assets — import a .glb to start.",
    );
  }, [project.dir, props]);

  const openModel = (path: string): void => {
    const problem = validateAssetPath(project, path);
    if (problem !== null) {
      setSurfaceLabel(problem);
      return;
    }
    setSelectedAsset(path);
    setPlaying(false);
    setStats(null);
    framedModelRef.current = "";
    setViewer(newViewer(path));
  };

  // Render the viewer / playing scene whenever state changes.
  React.useEffect(() => {
    if (!playing && viewer === null) return;
    const render = (): void => {
      try {
        const json = playing
          ? scene !== null
            ? sceneFrameJson(project, scene, VIEW_W, VIEW_H, debug)
            : null
          : viewer !== null
            ? animClip !== ""
              ? animationPreviewFrameJson(viewer, animClip, animTime, VIEW_W, VIEW_H)
              : viewerFrameJson(viewer, VIEW_W, VIEW_H)
            : null;
        if (json === null) return;
        const started = Date.now();
        const reply = Sevyn.gameRender(SURFACE_ID, json);
        setJsSamples((samples: number[]) =>
          pushFrameSample(samples, Date.now() - started),
        );
        setDaemonStats(parseDaemonStats(reply));
        if (!reply.ok) {
          const message = reply.error ?? "daemon refused the frame";
          setLastRenderError(message);
          setSurfaceLabel("Not rendered: " + message);
          return;
        }
        setLastRenderError(null);
        const models = (reply.models ?? []) as ModelStats[];
        if (models.length > 0) {
          const m = models[0];
          setStats(m);
          setSurfaceLabel(
            "wgpu " +
              (reply.backend ?? "") +
              " · " +
              (reply.device ?? "") +
              (reply.software ? " (software)" : " (GPU)") +
              " · " +
              m.tris +
              " tris",
          );
          // Frame the model from its real bounds, once.
          if (viewer !== null && framedModelRef.current !== m.path) {
            framedModelRef.current = m.path;
            const center: [number, number, number] = [
              (m.boundsMin[0] + m.boundsMax[0]) / 2,
              (m.boundsMin[1] + m.boundsMax[1]) / 2,
              (m.boundsMin[2] + m.boundsMax[2]) / 2,
            ];
            const size = [
              m.boundsMax[0] - m.boundsMin[0],
              m.boundsMax[1] - m.boundsMin[1],
              m.boundsMax[2] - m.boundsMin[2],
            ];
            const radius = Math.max(
              0.01,
              Math.sqrt(size[0] ** 2 + size[1] ** 2 + size[2] ** 2) / 2,
            );
            setViewer({ ...viewer, center, radius });
          }
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        setLastRenderError(message);
        setSurfaceLabel("wgpu surface unavailable: " + message);
      }
    };
    render();
    if (!playing && !animPlaying) return;
    const timer = setInterval(() => {
      if (animPlaying) setAnimTime((v) => v + 0.1);
      render();
    }, 100);
    return () => clearInterval(timer);
  }, [viewer, playing, scene, project, animClip, animTime, animPlaying, debug]);

  const doImport = async (): Promise<void> => {
    const r = importAssetCommand(project, importPath.trim());
    if ("error" in r) {
      props.log("err", r.error);
      return;
    }
    const dir = r.dest.slice(0, r.dest.lastIndexOf("/"));
    await props.exec(mkdirCommand(project.dir + "/assets"));
    await props.exec(mkdirCommand(dir));
    const copied = await props.exec(r.command);
    if (copied.code === 0) {
      props.log("note", "Imported " + r.dest);
      setImportPath("");
      await refreshAssets();
      if (isModelPath(r.dest)) openModel(r.dest);
    }
  };

  const doCook = async (): Promise<void> => {
    const targets = selectedAsset !== "" ? [selectedAsset] : assets;
    if (targets.length === 0) {
      props.log("err", "Nothing to cook — import or refresh assets first.");
      return;
    }
    for (const dir of GAME_ASSET_DIRS) {
      await props.exec(mkdirCommand(project.dir + "/" + dir));
    }
    const r = await props.exec(cookCommand(project, targets));
    props.log(
      r.code === 0 ? "note" : "err",
      r.code === 0
        ? "Cooked " + targets.length + " asset(s); manifest at assets/asset-manifest.json"
        : "Cook failed — see Output for the loader's reason.",
    );
  };

  const doExport = async (): Promise<void> => {
    if (scene !== null) await saveScene();
    for (const cmd of exportCommands(project, assets)) {
      const r = await props.exec(cmd);
      props.log(r.code === 0 ? "note" : "err", cmd + " -> exit " + r.code);
      if (r.code !== 0) {
        props.log("err", "Export stopped — fix the failing step above.");
        return;
      }
    }
    props.log("note", "Exported " + project.bundlePath + " (cooked, built, verified).");
  };

  const loadScene = async (): Promise<void> => {
    const path = scenePath(project);
    const r = await props.exec(catCommand(path));
    if (r.code !== 0) {
      setSceneError("No scene at " + path + " (create a Game project first).");
      setScene(null);
      return;
    }
    const parsed = parseSceneJson(r.out);
    if ("error" in parsed) {
      setSceneError(parsed.error);
      setScene(null);
      return;
    }
    setSceneError(null);
    setScene(parsed.scene);
    setHistory(newHistory(parsed.scene));
    setEntityIndex(0);
    props.log(
      "note",
      "Scene " + parsed.scene.name + ": " + parsed.scene.entities.length + " entities",
    );
  };

  const saveScene = async (): Promise<void> => {
    if (scene === null) return;
    const check = parseSceneJson(sceneToJson(scene));
    if ("error" in check) {
      props.log("err", "Scene not saved: " + check.error);
      setSceneError(check.error);
      return;
    }
    const path = scenePath(project);
    await props.exec(mkdirCommand(project.dir + "/assets/scenes"));
    let ok = true;
    for (const cmd of writeFileCommands(path, sceneToJson(scene))) {
      const r = await props.exec(cmd);
      if (r.code !== 0) ok = false;
    }
    if (ok) {
      // Our own save must not bounce back as a hot reload.
      const r = await props.exec(statManyCommand([path]));
      if (r.code === 0)
        sceneStatKeyRef.current = statKey(parseStatOutput(r.out)[0]);
    }
    props.log(ok ? "note" : "err", ok ? "Scene saved to " + path : "Scene save failed");
  };

  // Hot reload: re-read the scene file without restarting play,
  // preserving the selection by name (play camera is fixed).
  const reloadScene = React.useCallback(async (): Promise<boolean> => {
    const path = scenePath(project);
    const r = await props.exec(catCommand(path));
    if (r.code !== 0) {
      setReloadNote("Reload failed: no scene at " + path);
      return false;
    }
    const parsed = parseSceneJson(r.out);
    if ("error" in parsed) {
      setReloadNote("Reload refused (keeping current scene): " + parsed.error);
      return false;
    }
    const merged = mergeHotReload(parsed.scene, entityNameRef.current);
    setScene(merged.scene);
    setEntityIndex(merged.entityIndex);
    setHistory((h: EditorHistory | null) =>
      h === null ? newHistory(merged.scene) : historyPush(h, merged.scene),
    );
    setSceneError(null);
    setReloadNote(
      "Hot reloaded " + parsed.scene.name + " (" + parsed.scene.entities.length +
        " entities) — selection preserved, play kept running.",
    );
    return true;
  }, [project, props.exec]);

  React.useEffect(() => {
    entityNameRef.current =
      scene !== null && scene.entities.length > 0
        ? scene.entities[Math.min(entityIndex, scene.entities.length - 1)].name
        : null;
  }, [scene, entityIndex]);

  // Poll the scene file's size+mtime while playing. mtime is
  // whole seconds, so a same-second same-size edit can slip
  // past the poll — the Reload button covers that.
  React.useEffect(() => {
    if (!playing || !hotReload) return;
    sceneStatKeyRef.current = "";
    const timer = setInterval(() => {
      void (async () => {
        const r = await props.exec(statManyCommand([scenePath(project)]));
        if (r.code !== 0) return;
        const key = statKey(parseStatOutput(r.out)[0]);
        if (key === "" || key === sceneStatKeyRef.current) return;
        const first = sceneStatKeyRef.current === "";
        sceneStatKeyRef.current = key;
        if (!first) await reloadScene();
      })();
    }, 1000);
    return () => clearInterval(timer);
  }, [playing, hotReload, project, props.exec, reloadScene]);

  const loadGamedLog = async (): Promise<void> => {
    const counted = await props.exec(gamedLogLinesCommand());
    const total = parseInt(counted.out.trim(), 10);
    if (counted.code !== 0 || !isFinite(total)) {
      setGamedLog([]);
      setGamedLogError("No daemon log at " + GAMED_LOG_PATH + " yet.");
      return;
    }
    const r = await props.exec(gamedLogTailCommand(total, 40));
    if (r.code !== 0) {
      setGamedLog([]);
      setGamedLogError("Could not read " + GAMED_LOG_PATH + ".");
      return;
    }
    setGamedLog(tailLines(r.out, 40));
    setGamedLogError(lastErrorLine(r.out));
  };

  const orbit = (dyaw: number, dpitch: number, dzoom: number): void => {
    if (viewer === null) return;
    setViewer({
      ...viewer,
      yaw: viewer.yaw + dyaw,
      pitch: Math.max(-1.45, Math.min(1.45, viewer.pitch + dpitch)),
      distance: Math.max(1.2, Math.min(12, viewer.distance + dzoom)),
    });
  };

  const entity =
    scene !== null && scene.entities.length > 0
      ? scene.entities[Math.min(entityIndex, scene.entities.length - 1)]
      : null;

  const stepper = (
    label: string,
    value: number,
    step: number,
    apply: (v: number) => void,
  ): React.ReactElement => (
    <View
      key={label}
      style={{ flexDirection: "row", alignItems: "center", marginBottom: 4 }}
    >
      <Text
        style={{
          ...typeStyle("caption"),
          color: c.textSecondary,
          width: 74,
        }}
      >
        {label}
      </Text>
      <SmallButton
        label="−"
        colors={c}
        accentFill={props.accentFill}
        onPress={() => apply(Math.round((value - step) * 100) / 100)}
      />
      <Text
        style={{
          ...typeStyle("caption"),
          color: c.textPrimary,
          width: 52,
          textAlign: "center",
        }}
      >
        {value.toFixed(2)}
      </Text>
      <SmallButton
        label="+"
        colors={c}
        accentFill={props.accentFill}
        onPress={() => apply(Math.round((value + step) * 100) / 100)}
      />
    </View>
  );

  const sectionTitle = (label: string): React.ReactElement => (
    <Text
      style={{
        ...typeStyle("caption"),
        color: c.textMuted,
        fontWeight: "bold",
        letterSpacing: 1,
        marginTop: 12,
        marginBottom: 6,
      }}
    >
      {label}
    </Text>
  );

  // Cycle-button for enum component fields (kind/shape/target).
  const cycleButton = (
    label: string,
    options: string[],
    current: string,
    apply: (v: string) => void,
  ): React.ReactElement => (
    <View
      key={label}
      style={{ flexDirection: "row", alignItems: "center", marginBottom: 4 }}
    >
      <Text style={{ ...typeStyle("caption"), color: c.textSecondary, width: 74 }}>
        {label}
      </Text>
      <SmallButton
        label={current + " ▸"}
        colors={c}
        accentFill={props.accentFill}
        onPress={() => {
          const next = options[(options.indexOf(current) + 1) % options.length];
          if (next !== undefined) apply(next);
        }}
      />
    </View>
  );

  const componentSection = (
    title: string,
    component: ComponentName,
    present: boolean,
    fields: React.ReactElement | null,
  ): React.ReactElement => (
    <View key={component}>
      {sectionTitle(title)}
      {scene !== null && entity !== null ? (
        present ? (
          <View>
            {fields}
            <SmallButton
              label={"Remove " + title.toLowerCase()}
              colors={c}
              accentFill={props.accentFill}
              onPress={() => applyScene(setComponent(scene, entityIndex, component, null))}
            />
          </View>
        ) : (
          <SmallButton
            label={"Add " + title.toLowerCase()}
            colors={c}
            accentFill={props.accentFill}
            onPress={() =>
              applyScene(
                setComponent(
                  scene,
                  entityIndex,
                  component,
                  defaultComponent(scene, entityIndex, component),
                ),
              )
            }
          />
        )
      ) : null}
    </View>
  );

  return (
    <View style={{ flex: 1, flexDirection: "row" }}>
      {/* Asset browser */}
      <View style={{ width: 300, paddingRight: 12 }}>
        <Text
          style={{
            ...typeStyle("caption"),
            color: c.textMuted,
            fontWeight: "bold",
            letterSpacing: 1,
            marginBottom: 6,
          }}
        >
          ASSETS
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          <SmallButton
            label="Refresh"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => void refreshAssets()}
          />
          <SmallButton
            label="Cook"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => void doCook()}
          />
        </View>
        <ScrollView style={{ maxHeight: 120 }}>
          {assets.length === 0 ? (
            <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
              No assets listed yet. Refresh after creating a Game project or importing a
              model.
            </Text>
          ) : (
            assets.map((path) => (
              <Pressable
                key={path}
                accessibilityLabel={"Asset " + path}
                onPress={() => {
                  setSelectedAsset(path);
                  if (isModelPath(path)) openModel(path);
                }}
                style={{
                  padding: 6,
                  borderRadius: 6,
                  marginBottom: 4,
                  backgroundColor: selectedAsset === path ? c.elevated : c.sunken,
                  borderWidth: 1,
                  borderColor: selectedAsset === path ? props.accentFill : c.border,
                }}
              >
                <Text style={{ ...typeStyle("caption"), color: c.textPrimary }}>
                  {(assetKind(path) === "model"
                    ? "◆ "
                    : assetKind(path) === "texture"
                      ? "▦ "
                      : assetKind(path) === "sound"
                        ? "♪ "
                        : assetKind(path) === "scene"
                          ? "▤ "
                          : "• ") +
                    path.split("/").pop() +
                    "  ·  " +
                    assetKind(path) +
                    (assetSizes[path] !== undefined
                      ? "  ·  " + formatBytes(assetSizes[path])
                      : "") +
                    (isModelPath(path) ? "  ·  tap to preview" : "")}
                </Text>
              </Pressable>
            ))
          )}
        </ScrollView>
        <TextInput
          value={importPath}
          onChangeText={setImportPath}
          placeholder="/data/Downloads/model.glb"
          autoCapitalize="none"
          autoCorrect={false}
          style={{
            ...typeStyle("caption"),
            color: c.textPrimary,
            backgroundColor: c.sunken,
            borderWidth: 1,
            borderColor: c.border,
            borderRadius: 7,
            padding: 7,
            marginTop: 6,
            marginBottom: 6,
          }}
        />
        <SmallButton
          label="Import asset"
          colors={c}
          accentFill={props.accentFill}
          onPress={() => void doImport()}
        />
      </View>

      {/* Model viewer / play-in-editor */}
      <ScrollView style={{ width: VIEW_W + 12 }}>
        <View style={{ width: VIEW_W }}>
        <Text
          style={{
            ...typeStyle("caption"),
            color: c.textMuted,
            fontWeight: "bold",
            letterSpacing: 1,
            marginBottom: 6,
          }}
        >
          {playing ? "PLAY IN EDITOR" : "MODEL VIEWER"}
        </Text>
        <SevynGameView
          surfaceId={SURFACE_ID}
          style={{
            width: VIEW_W,
            height: VIEW_H,
            backgroundColor: "#87ceeb",
            borderRadius: 10,
            overflow: "hidden",
          }}
        />
        <Text
          style={{
            ...typeStyle("caption"),
            color: c.textSecondary,
            marginTop: 6,
            marginBottom: 6,
          }}
        >
          {surfaceLabel}
          {stats !== null && stats.warnings.length > 0
            ? " · " + stats.warnings.join("; ")
            : ""}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          <SmallButton
            label="◀ Orbit"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => orbit(-0.35, 0, 0)}
          />
          <SmallButton
            label="Orbit ▶"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => orbit(0.35, 0, 0)}
          />
          <SmallButton
            label="Pitch +"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => orbit(0, 0.2, 0)}
          />
          <SmallButton
            label="Pitch −"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => orbit(0, -0.2, 0)}
          />
          <SmallButton
            label="Zoom in"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => orbit(0, 0, -0.6)}
          />
          <SmallButton
            label="Zoom out"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => orbit(0, 0, 0.6)}
          />
          <SmallButton
            label="Wireframe"
            colors={c}
            accentFill={props.accentFill}
            active={viewer?.wireframe === true}
            onPress={() =>
              viewer !== null && setViewer({ ...viewer, wireframe: !viewer.wireframe })
            }
          />
        </View>
        {stats !== null && (stats.clips?.length ?? 0) > 0 ? (
          <View>
            <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
              {"Animation: " +
                (stats.clips ?? []).join(", ") +
                " · skins " +
                String(stats.skins ?? 0) +
                " · joints " +
                String(stats.joints ?? 0)}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 4 }}>
              {(stats.clips ?? []).map((clip) => (
                <SmallButton
                  key={clip}
                  label={clip}
                  colors={c}
                  accentFill={props.accentFill}
                  active={animClip === clip}
                  onPress={() => {
                    setAnimClip(clip);
                    setAnimTime(0);
                    setAnimPlaying(true);
                  }}
                />
              ))}
              <SmallButton
                label={animPlaying ? "Pause clip" : "Play clip"}
                colors={c}
                accentFill={props.accentFill}
                onPress={() => setAnimPlaying(!animPlaying)}
              />
              <SmallButton
                label="Scrub +0.1s"
                colors={c}
                accentFill={props.accentFill}
                onPress={() => setAnimTime((v) => v + 0.1)}
              />
            </View>
          </View>
        ) : null}
        {stats !== null ? (
          <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
            {stats.materials
              .map(
                (m) =>
                  m.mesh +
                  " · " +
                  (m.material || "default material") +
                  " · " +
                  m.tris +
                  " tris" +
                  (m.texture ? " · textured" : " · base colour"),
              )
              .join("\n")}
          </Text>
        ) : null}

        {/* Profiler: daemon stats when the reply carries them,
            else JS-measured + scene-counted, labeled per line. */}
        <Text
          style={{
            ...typeStyle("caption"),
            color: c.textMuted,
            fontWeight: "bold",
            letterSpacing: 1,
            marginTop: 14,
            marginBottom: 6,
          }}
        >
          PROFILER
        </Text>
        <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
          {profilerLines({
            daemon: daemonStats,
            jsSamples,
            scene: scene !== null ? sceneStats(scene) : null,
            modelTris: stats?.tris ?? null,
          }).join("\n") + "\n" + profilerDepthLines(jsSamples).join("\n")}
        </Text>

        {/* Gameplay scripting + shader graph / material editor
            + sevyn-gamed adaptive knobs (0.7.0). */}
        <Text
          style={{
            ...typeStyle("caption"),
            color: c.textMuted,
            fontWeight: "bold",
            letterSpacing: 1,
            marginTop: 14,
            marginBottom: 6,
          }}
        >
          GAMEPLAY SCRIPTING
        </Text>
        <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
          {scene === null
            ? "Load a scene, select an entity, then attach a script (onStart/onUpdate/onCollide hooks, restricted bridge — no network/host APIs)."
            : "Selected: " +
              (scene.entities[entityIndex]?.name ?? "none") +
              (scene.entities[entityIndex]?.script
                ? " · script " + scene.entities[entityIndex].script.path +
                  " (" + scene.entities[entityIndex].script.hooks.join(", ") + ")"
                : " · no script attached")}
          {scriptNote ? "\n" + scriptNote : ""}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          <SmallButton
            label="Attach patrol script"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => {
              if (scene === null || !scene.entities[entityIndex]) return;
              const entity = scene.entities[entityIndex];
              const source = gameplayScriptTemplate(entity.name);
              const check = validateGameplayScript(source);
              if (check.errors.length > 0) {
                setScriptNote(check.errors[0]);
                return;
              }
              const rel =
                "scripts/" +
                entity.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") +
                ".ts";
              void (async () => {
                await props.exec(mkdirCommand(project.dir + "/scripts"));
                for (const cmd of writeFileCommands(project.dir + "/" + rel, source)) {
                  await props.exec(cmd);
                }
                applyScene(
                  attachScript(scene, entityIndex, { path: rel, hooks: check.hooks }),
                );
                setScriptNote("Wrote " + rel + " — save the scene to keep the attachment.");
              })();
            }}
          />
          <SmallButton
            label="Test onUpdate (1s)"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => {
              if (scene === null || !scene.entities[entityIndex]) return;
              const entity = { ...scene.entities[entityIndex] };
              const source = gameplayScriptTemplate(entity.name);
              const logs: string[] = [];
              const err = runGameplayHook(source, "onUpdate", {
                entity,
                dt: 1,
                time: 1,
                input: {},
                log: (m) => logs.push(m),
              });
              setScriptNote(
                err ??
                  "onUpdate ran: position [" +
                    entity.position.map((v) => v.toFixed(2)).join(", ") +
                    "] rotationY " + (entity.rotationY ?? 0).toFixed(2),
              );
            }}
          />
        </View>

        <Text
          style={{
            ...typeStyle("caption"),
            color: c.textMuted,
            fontWeight: "bold",
            letterSpacing: 1,
            marginTop: 14,
            marginBottom: 6,
          }}
        >
          SHADER GRAPH / MATERIAL
        </Text>
        <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
          {(() => {
            const graph = SHADER_PRESETS[shaderPreset % SHADER_PRESETS.length];
            const compiled = compileShaderGraph(graph);
            const preview = previewShaderGraph(graph, [0.5, 0.5], 1);
            return (
              graph.name + " · " + graph.nodes.length + " nodes · preview rgb(" +
              preview.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255)).join(", ") +
              ") · metallic " + compiled.metallic.toFixed(2) +
              " roughness " + compiled.roughness.toFixed(2) +
              (compiled.errors.length > 0 ? " · " + compiled.errors[0] : " · WGSL compiles")
            );
          })()}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          <SmallButton
            label="Next preset"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => setShaderPreset((v) => (v + 1) % SHADER_PRESETS.length)}
          />
          <SmallButton
            label="Apply to selected entity"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => {
              if (scene === null || !scene.entities[entityIndex]) return;
              const graph = SHADER_PRESETS[shaderPreset % SHADER_PRESETS.length];
              applyScene(applyMaterial(scene, entityIndex, compileShaderGraph(graph)));
              setScriptNote("Applied " + graph.name + " material — save the scene to keep it.");
            }}
          />
        </View>

        <Text
          style={{
            ...typeStyle("caption"),
            color: c.textMuted,
            fontWeight: "bold",
            letterSpacing: 1,
            marginTop: 14,
            marginBottom: 6,
          }}
        >
          GAMED FRAME / ADAPTIVE
        </Text>
        <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
          {adaptiveKnobsLabel(
            { ceilingTier, adaptive: adaptiveWalk, targetFrameMs: 16.7 },
            parseGamedFrameStats(
              daemonStats === null
                ? null
                : { ok: true, frameMsEma: daemonStats.frameMs ?? undefined },
            ),
          ) +
            " · recommended ceiling tier " +
            recommendCeilingTier(daemonStats?.frameMs ?? null)}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          {[0, 1, 2].map((tier) => (
            <SmallButton
              key={tier}
              label={"Ceiling " + tier}
              colors={c}
              accentFill={props.accentFill}
              active={ceilingTier === tier}
              onPress={() => setCeilingTier(tier)}
            />
          ))}
          <SmallButton
            label={adaptiveWalk ? "Adaptive walk on" : "Adaptive walk off"}
            colors={c}
            accentFill={props.accentFill}
            active={adaptiveWalk}
            onPress={() => setAdaptiveWalk(!adaptiveWalk)}
          />
        </View>

        {/* Editor depth (0.8.0): animation graph, sequencer,
            probe placement, navmesh, script state machine. */}
        {sectionTitle("ANIMATION GRAPH")}
        <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
          {(() => {
            const graph = defaultAnimGraph();
            const errors = validateAnimGraph(graph);
            const weights = blendSpaceWeights(animSpeed, [[0, "idle"], [2.2, "walk"], [5.5, "run"]]);
            return (
              "State " + animState + " · speed " + animSpeed.toFixed(1) +
              " · blend " + weights.map((w) => w.state + " " + Math.round(w.weight * 100) + "%").join(" / ") +
              (errors.length ? " · " + errors[0] : " · graph valid, all states reachable")
            );
          })()}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          {[0, 1.6, 3.4, 6].map((speed) => (
            <SmallButton key={speed} label={"Speed " + speed} colors={c} accentFill={props.accentFill}
              active={animSpeed === speed}
              onPress={() => {
                setAnimSpeed(speed);
                const next = evaluateAnimGraph(defaultAnimGraph(), animState, { speed });
                if (next) setAnimState(next.to);
              }} />
          ))}
          <SmallButton label="Attack" colors={c} accentFill={props.accentFill}
            onPress={() => {
              const next = evaluateAnimGraph(defaultAnimGraph(), animState, { attack: 1, speed: animSpeed });
              if (next) setAnimState(next.to);
            }} />
          <SmallButton label="Reset idle" colors={c} accentFill={props.accentFill}
            onPress={() => { setAnimState("idle"); setAnimSpeed(0); }} />
        </View>

        {sectionTitle("SEQUENCER")}
        <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
          {(() => {
            const seq = defaultSequence();
            const sample = sampleSequence(seq, seqTime);
            const errors = validateSequence(seq);
            return (
              seq.name + " · t=" + seqTime.toFixed(1) + "/" + seq.duration + "s · " +
              Object.entries(sample).map(([k, v]) => k + "=" + v.toFixed(2)).join(" · ") +
              " · markers " + seq.markers.map((m) => m.time + "s " + m.label).join(", ") +
              (errors.length ? " · " + errors[0] : "")
            );
          })()}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          {[0, 1.6, 3.2, 5.3, 6.5].map((t) => (
            <SmallButton key={t} label={t + "s"} colors={c} accentFill={props.accentFill}
              active={seqTime === t} onPress={() => setSeqTime(t)} />
          ))}
        </View>

        {sectionTitle("GI PROBES + NAVMESH")}
        <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
          {scene === null
            ? "Load a scene to place irradiance probes and bake a navmesh from its colliders."
            : (() => {
                const { bounds, colliders } = sceneBoundsAndColliders(scene);
                const grid = placeProbes(bounds, probeSpacing, 2.2, colliders);
                const coverage = probeCoverage(grid);
                const nav = bakeNavGrid(bounds, 1, colliders);
                const walkable = nav.walkable.filter(Boolean).length;
                const path = scene.entities.length >= 2
                  ? navPath(nav,
                      [scene.entities[0].position[0], scene.entities[0].position[2]],
                      [scene.entities[scene.entities.length - 1].position[0],
                       scene.entities[scene.entities.length - 1].position[2]])
                  : null;
                return (
                  "Probes " + coverage.count + " @ " + probeSpacing + "m spacing (" +
                  coverage.densityPer100m2 + "/100m², colliders skipped) · navmesh " +
                  nav.cols + "x" + nav.rows + " cells, " + walkable + " walkable · path " +
                  (path ? path.points.length + " points, " + path.length.toFixed(1) + "m" : "none (blocked or <2 entities)")
                );
              })()}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          {[3, 6, 12].map((spacing) => (
            <SmallButton key={spacing} label={"Probes " + spacing + "m"} colors={c} accentFill={props.accentFill}
              active={probeSpacing === spacing} onPress={() => setProbeSpacing(spacing)} />
          ))}
        </View>

        {sectionTitle("SCRIPT STATE MACHINE + EVENTS")}
        <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
          {(() => {
            const machine = defaultScriptStateMachine();
            const errors = [
              ...validateScriptStateMachine(machine),
              ...(scene ? validateScriptBindings(
                [{ entity: scene.entities[entityIndex]?.name ?? "", event: "onEnterZone", handler: "onEnterZone" }],
                scene.entities.map((e) => e.name)) : []),
            ];
            return (
              "AI state " + scriptState + " · states " + machine.states.join(" → ") +
              (errors.length ? " · " + errors[0] : " · bindings valid")
            );
          })()}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          {["onEnterZone", "onInteract", "onDamage", "onTimer", "onExitZone"].map((event) => (
            <SmallButton key={event} label={event} colors={c} accentFill={props.accentFill}
              onPress={() => setScriptState((cur) => stepScriptStateMachine(defaultScriptStateMachine(), cur, event))} />
          ))}
        </View>

        {/* Visual debugging overlays in the play frame. */}
        <Text
          style={{
            ...typeStyle("caption"),
            color: c.textMuted,
            fontWeight: "bold",
            letterSpacing: 1,
            marginTop: 14,
            marginBottom: 6,
          }}
        >
          VISUAL DEBUG
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          <SmallButton
            label="Colliders"
            colors={c}
            accentFill={props.accentFill}
            active={debug.colliders}
            onPress={() => setDebug({ ...debug, colliders: !debug.colliders })}
          />
          <SmallButton
            label="Joint anchors"
            colors={c}
            accentFill={props.accentFill}
            active={debug.joints}
            onPress={() => setDebug({ ...debug, joints: !debug.joints })}
          />
          <SmallButton
            label="Streaming cells"
            colors={c}
            accentFill={props.accentFill}
            active={debug.cells}
            onPress={() => setDebug({ ...debug, cells: !debug.cells })}
          />
        </View>
        <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
          {scene === null
            ? "Load a scene to overlay colliders (green, trigger yellow), joint anchors (pink) and cell bounds (cyan). Overlay quads draw under the mesh pass, so parts behind a model are occluded."
            : (() => {
                const hit = raycastColliders(scene, PLAY_CAMERA.eye, [
                  PLAY_CAMERA.target[0] - PLAY_CAMERA.eye[0],
                  PLAY_CAMERA.target[1] - PLAY_CAMERA.eye[1],
                  PLAY_CAMERA.target[2] - PLAY_CAMERA.eye[2],
                ]);
                return (
                  "Raycast probe (camera centre, JS-side approx): " +
                  (hit === null
                    ? "no collider hit"
                    : hit.entity + " at " + hit.distance + " units")
                );
              })()}
        </Text>

        {/* Daemon crash/log panel. */}
        <Text
          style={{
            ...typeStyle("caption"),
            color: c.textMuted,
            fontWeight: "bold",
            letterSpacing: 1,
            marginTop: 14,
            marginBottom: 6,
          }}
        >
          DAEMON LOG
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          <SmallButton
            label="Load sevyn-gamed log"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => void loadGamedLog()}
          />
        </View>
        <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
          {GAMED_LOG_PATH}
          {lastRenderError !== null ? "\nLast render error: " + lastRenderError : ""}
          {gamedLogError !== null ? "\nLast log error: " + gamedLogError : ""}
        </Text>
        {gamedLog.length > 0 ? (
          <ScrollView
            style={{
              maxHeight: 160,
              backgroundColor: c.sunken,
              borderWidth: 1,
              borderColor: c.border,
              borderRadius: 7,
              padding: 7,
              marginTop: 6,
            }}
          >
            <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
              {gamedLog.join("\n")}
            </Text>
          </ScrollView>
        ) : null}
        </View>
      </ScrollView>

      {/* Scene inspector */}
      <View style={{ flex: 1, paddingLeft: 12 }}>
        <Text
          style={{
            ...typeStyle("caption"),
            color: c.textMuted,
            fontWeight: "bold",
            letterSpacing: 1,
            marginBottom: 6,
          }}
        >
          SCENE INSPECTOR
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          <SmallButton
            label="Load scene"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => void loadScene()}
          />
          <SmallButton
            label="Save scene"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => void saveScene()}
          />
          <SmallButton
            label={playing ? "Stop" : "Play in editor"}
            colors={c}
            accentFill={props.accentFill}
            active={playing}
            onPress={() => {
              if (scene === null && !playing) {
                void loadScene().then(() => setPlaying(true));
              } else {
                setPlaying(!playing);
              }
            }}
          />
          <SmallButton
            label="Reload scene"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => void reloadScene()}
          />
          <SmallButton
            label="Hot reload"
            colors={c}
            accentFill={props.accentFill}
            active={hotReload}
            onPress={() => setHotReload(!hotReload)}
          />
        </View>
        {reloadNote !== "" ? (
          <Text style={{ ...typeStyle("caption"), color: c.textSecondary, marginBottom: 6 }}>
            {reloadNote}
            {hotReload && playing
              ? " Watching main.scene.json (1s poll; same-second same-size edits need Reload)."
              : ""}
          </Text>
        ) : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          <SmallButton
            label="Undo"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => {
              if (history !== null) {
                const next = historyUndo(history);
                setHistory(next);
                setScene(next.present);
              }
            }}
          />
          <SmallButton
            label="Redo"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => {
              if (history !== null) {
                const next = historyRedo(history);
                setHistory(next);
                setScene(next.present);
              }
            }}
          />
          <SmallButton
            label="Add entity"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => scene !== null && applyScene(addEntity(scene))}
          />
          <SmallButton
            label="Duplicate"
            colors={c}
            accentFill={props.accentFill}
            onPress={() =>
              scene !== null && applyScene(duplicateEntity(scene, entityIndex))
            }
          />
          <SmallButton
            label="Remove"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => scene !== null && applyScene(removeEntity(scene, entityIndex))}
          />
          <SmallButton
            label="Export .sevyn"
            colors={c}
            accentFill={props.accentFill}
            onPress={() => void doExport()}
          />
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          {(["move", "rotate", "scale"] as GizmoMode[]).map((mode) => (
            <SmallButton
              key={mode}
              label={"Gizmo: " + mode}
              colors={c}
              accentFill={props.accentFill}
              active={gizmoMode === mode}
              onPress={() => setGizmoMode(mode)}
            />
          ))}
          {scene !== null && entity !== null
            ? (["x", "y", "z"] as const).map((axis) => (
                <View key={axis} style={{ flexDirection: "row" }}>
                  <SmallButton
                    label={axis + "−"}
                    colors={c}
                    accentFill={props.accentFill}
                    onPress={() =>
                      applyScene(
                        gizmoApply(
                          scene,
                          entityIndex,
                          gizmoMode,
                          axis,
                          gizmoMode === "move"
                            ? -0.5
                            : gizmoMode === "rotate"
                              ? -0.2
                              : -0.1,
                        ),
                      )
                    }
                  />
                  <SmallButton
                    label={axis + "+"}
                    colors={c}
                    accentFill={props.accentFill}
                    onPress={() =>
                      applyScene(
                        gizmoApply(
                          scene,
                          entityIndex,
                          gizmoMode,
                          axis,
                          gizmoMode === "move" ? 0.5 : gizmoMode === "rotate" ? 0.2 : 0.1,
                        ),
                      )
                    }
                  />
                </View>
              ))
            : null}
        </View>
        {sceneError !== null ? (
          <Text style={{ ...typeStyle("caption"), color: "#E5484D" }}>{sceneError}</Text>
        ) : null}
        {scene !== null ? (
          <ScrollView style={{ flex: 1 }}>
            {hierarchyRows(scene).map((row) => {
              const e = scene.entities[row.index];
              const i = row.index;
              return (
                <Pressable
                  key={e.name + i}
                  accessibilityLabel={"Entity " + e.name}
                  onPress={() => setEntityIndex(i)}
                  style={{
                    padding: 6,
                    borderRadius: 6,
                    marginBottom: 4,
                    backgroundColor: i === entityIndex ? c.elevated : c.sunken,
                    borderWidth: 1,
                    borderColor: i === entityIndex ? props.accentFill : c.border,
                  }}
                >
                  <Text style={{ ...typeStyle("caption"), color: c.textPrimary }}>
                    {"  ".repeat(row.depth) +
                      e.name +
                      (e.model ? "  ·  " + e.model : "  ·  no model") +
                      (e.animation ? "  ·  clip " + e.animation.clip : "") +
                      (e.light ? "  ·  " + e.light.kind + " light" : "") +
                      (e.rigidBody ? "  ·  body:" + e.rigidBody.kind : "") +
                      (e.collider ? "  ·  collider:" + e.collider.shape : "") +
                      (e.joint ? "  ·  joint:" + e.joint.kind + "→" + e.joint.target : "") +
                      (e.lod ? "  ·  LOD" : "") +
                      (cellIdFor(scene, e) !== null
                        ? "  ·  cell " + cellIdFor(scene, e)
                        : "")}
                  </Text>
                </Pressable>
              );
            })}
            {entity !== null ? (
              <View style={{ marginTop: 8 }}>
                {stepper("x", entity.position[0], 0.5, (v) =>
                  applyScene(editSceneEntity(scene, entityIndex, "x", v)),
                )}
                {stepper("y", entity.position[1], 0.25, (v) =>
                  applyScene(editSceneEntity(scene, entityIndex, "y", v)),
                )}
                {stepper("z", entity.position[2], 0.5, (v) =>
                  applyScene(editSceneEntity(scene, entityIndex, "z", v)),
                )}
                {stepper("rotationY", entity.rotationY ?? 0, 0.2, (v) =>
                  applyScene(editSceneEntity(scene, entityIndex, "rotationY", v)),
                )}
                {stepper("scale", entity.scale ?? 1, 0.1, (v) =>
                  applyScene(editSceneEntity(scene, entityIndex, "scale", v)),
                )}
                {componentSection(
                  "RIGID BODY",
                  "rigidBody",
                  entity.rigidBody !== undefined,
                  entity.rigidBody !== undefined ? (
                    <View>
                      {cycleButton(
                        "kind",
                        ["static", "dynamic", "kinematic"],
                        entity.rigidBody.kind,
                        (v) =>
                          applyScene(
                            editComponentField(scene, entityIndex, "rigidBody", "kind", v),
                          ),
                      )}
                      {stepper("mass", entity.rigidBody.mass ?? 1, 0.5, (v) =>
                        applyScene(
                          editComponentField(scene, entityIndex, "rigidBody", "mass", v),
                        ),
                      )}
                      {stepper("gravity", entity.rigidBody.gravityScale ?? 1, 0.1, (v) =>
                        applyScene(
                          editComponentField(
                            scene,
                            entityIndex,
                            "rigidBody",
                            "gravityScale",
                            v,
                          ),
                        ),
                      )}
                      {stepper("lin damp", entity.rigidBody.linearDamping ?? 0, 0.05, (v) =>
                        applyScene(
                          editComponentField(
                            scene,
                            entityIndex,
                            "rigidBody",
                            "linearDamping",
                            v,
                          ),
                        ),
                      )}
                      {stepper("ang damp", entity.rigidBody.angularDamping ?? 0, 0.05, (v) =>
                        applyScene(
                          editComponentField(
                            scene,
                            entityIndex,
                            "rigidBody",
                            "angularDamping",
                            v,
                          ),
                        ),
                      )}
                      <SmallButton
                        label={
                          "Starts asleep: " + (entity.rigidBody.sleeping ? "yes" : "no")
                        }
                        colors={c}
                        accentFill={props.accentFill}
                        active={entity.rigidBody.sleeping === true}
                        onPress={() =>
                          applyScene(
                            editComponentField(
                              scene,
                              entityIndex,
                              "rigidBody",
                              "sleeping",
                              !(entity.rigidBody?.sleeping ?? false),
                            ),
                          )
                        }
                      />
                    </View>
                  ) : null,
                )}
                {componentSection(
                  "COLLIDER",
                  "collider",
                  entity.collider !== undefined,
                  entity.collider !== undefined ? (
                    <View>
                      {cycleButton(
                        "shape",
                        ["box", "sphere", "capsule"],
                        entity.collider.shape,
                        (v) =>
                          applyScene(
                            editComponentField(scene, entityIndex, "collider", "shape", v),
                          ),
                      )}
                      {stepper("size x/r", entity.collider.size?.[0] ?? 0.5, 0.1, (v) =>
                        applyScene(editColliderSize(scene, entityIndex, 0, v)),
                      )}
                      {stepper("size y/h", entity.collider.size?.[1] ?? 0.5, 0.1, (v) =>
                        applyScene(editColliderSize(scene, entityIndex, 1, v)),
                      )}
                      {stepper("size z", entity.collider.size?.[2] ?? 0.5, 0.1, (v) =>
                        applyScene(editColliderSize(scene, entityIndex, 2, v)),
                      )}
                      {stepper("friction", entity.collider.friction ?? 0.5, 0.1, (v) =>
                        applyScene(
                          editComponentField(scene, entityIndex, "collider", "friction", v),
                        ),
                      )}
                      {stepper("bounce", entity.collider.restitution ?? 0, 0.1, (v) =>
                        applyScene(
                          editComponentField(
                            scene,
                            entityIndex,
                            "collider",
                            "restitution",
                            v,
                          ),
                        ),
                      )}
                      <SmallButton
                        label={"Trigger sensor: " + (entity.collider.trigger ? "yes" : "no")}
                        colors={c}
                        accentFill={props.accentFill}
                        active={entity.collider.trigger === true}
                        onPress={() =>
                          applyScene(
                            editComponentField(
                              scene,
                              entityIndex,
                              "collider",
                              "trigger",
                              !(entity.collider?.trigger ?? false),
                            ),
                          )
                        }
                      />
                    </View>
                  ) : null,
                )}
                {componentSection(
                  "JOINT",
                  "joint",
                  entity.joint !== undefined,
                  entity.joint !== undefined ? (
                    <View>
                      {cycleButton(
                        "kind",
                        ["distance", "ball", "hinge"],
                        entity.joint.kind,
                        (v) =>
                          applyScene(
                            editComponentField(scene, entityIndex, "joint", "kind", v),
                          ),
                      )}
                      {cycleButton(
                        "target",
                        scene.entities
                          .filter((_: unknown, i: number) => i !== entityIndex)
                          .map((e: { name: string }) => e.name),
                        entity.joint.target,
                        (v) =>
                          applyScene(
                            editComponentField(scene, entityIndex, "joint", "target", v),
                          ),
                      )}
                      {stepper("limit min", entity.joint.limitMin ?? 0, 0.1, (v) =>
                        applyScene(
                          editComponentField(scene, entityIndex, "joint", "limitMin", v),
                        ),
                      )}
                      {stepper("limit max", entity.joint.limitMax ?? 0, 0.1, (v) =>
                        applyScene(
                          editComponentField(scene, entityIndex, "joint", "limitMax", v),
                        ),
                      )}
                      {stepper("motor", entity.joint.motorSpeed ?? 0, 0.5, (v) =>
                        applyScene(
                          editComponentField(scene, entityIndex, "joint", "motorSpeed", v),
                        ),
                      )}
                    </View>
                  ) : null,
                )}
                {componentSection(
                  "LOD / STREAMING",
                  "lod",
                  entity.lod !== undefined,
                  entity.lod !== undefined ? (
                    <View>
                      {stepper("near", entity.lod.near ?? 30, 5, (v) =>
                        applyScene(editComponentField(scene, entityIndex, "lod", "near", v)),
                      )}
                      {stepper("far", entity.lod.far ?? 90, 10, (v) =>
                        applyScene(editComponentField(scene, entityIndex, "lod", "far", v)),
                      )}
                      <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
                        {"Cell " +
                          (cellIdFor(scene, entity) ?? "— (no streaming grid)") +
                          (scene.streaming
                            ? " · cell size " +
                              scene.streaming.cellSize +
                              (scene.streaming.budgetCells !== undefined
                                ? " · budget " + scene.streaming.budgetCells + " cells"
                                : "")
                            : "")}
                      </Text>
                    </View>
                  ) : null,
                )}
              </View>
            ) : null}
          </ScrollView>
        ) : (
          <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
            Load assets/scenes/main.scene.json to inspect entities, edit transforms, save,
            and play the scene on the wgpu surface.
          </Text>
        )}
      </View>
    </View>
  );
}
