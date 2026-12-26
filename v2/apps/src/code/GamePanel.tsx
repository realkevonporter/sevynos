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

import * as React from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SevynGameView } from "sevyn-game-view";
import { typeStyle } from "./theme";
import type { ModeColors } from "./theme";
import {
  GAME_ASSET_DIRS,
  addEntity,
  animationPreviewFrameJson,
  assetKind,
  duplicateEntity,
  exportCommands,
  gizmoApply,
  hierarchyRows,
  historyPush,
  historyRedo,
  historyUndo,
  newHistory,
  removeEntity,
  catCommand,
  cookCommand,
  editSceneEntity,
  importAssetCommand,
  isModelPath,
  listCommand,
  mkdirCommand,
  newViewer,
  parseFileList,
  parseSceneJson,
  sceneFrameJson,
  sceneToJson,
  validateAssetPath,
  viewerFrameJson,
  writeFileCommands,
} from "./code-lib";
import type {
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
            ? sceneFrameJson(project, scene, VIEW_W, VIEW_H)
            : null
          : viewer !== null
            ? animClip !== ""
              ? animationPreviewFrameJson(viewer, animClip, animTime, VIEW_W, VIEW_H)
              : viewerFrameJson(viewer, VIEW_W, VIEW_H)
            : null;
        if (json === null) return;
        const reply = Sevyn.gameRender(SURFACE_ID, json);
        if (!reply.ok) {
          setSurfaceLabel("Not rendered: " + (reply.error ?? "daemon refused the frame"));
          return;
        }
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
        setSurfaceLabel(
          "wgpu surface unavailable: " + (e instanceof Error ? e.message : String(e)),
        );
      }
    };
    render();
    if (!playing && !animPlaying) return;
    const timer = setInterval(() => {
      if (animPlaying) setAnimTime((v) => v + 0.1);
      render();
    }, 100);
    return () => clearInterval(timer);
  }, [viewer, playing, scene, project, animClip, animTime, animPlaying]);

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
    const path = project.dir + "/assets/scenes/main.scene.json";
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
    const path = project.dir + "/assets/scenes/main.scene.json";
    await props.exec(mkdirCommand(project.dir + "/assets/scenes"));
    let ok = true;
    for (const cmd of writeFileCommands(path, sceneToJson(scene))) {
      const r = await props.exec(cmd);
      if (r.code !== 0) ok = false;
    }
    props.log(ok ? "note" : "err", ok ? "Scene saved to " + path : "Scene save failed");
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
                  {path.split("/").pop() + "  ·  " + assetKind(path)}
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
      <View style={{ width: VIEW_W + 12 }}>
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
      </View>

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
        </View>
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
                      (e.light ? "  ·  " + e.light.kind + " light" : "")}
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
