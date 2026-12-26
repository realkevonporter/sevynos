// Sevyn Code — RN IDE chrome (Fabric, 2026-12-12).
//
// Kevon approved the mockup 2026-12-12 ~05:30 EST. Scope:
// ~/workspace/sevyn-code/SCOPE.md. This is P1 chrome: project
// templates (manifest.json + RN entry), explorer, editor surface,
// Build / Run / Publish toolbar wired to the real `sevyn` CLI via
// cli.exec, AI panel, integrated terminal (= sevyn CLI, locked
// 2026-09-26 — no Linux shell), and Problems / Output panels.
//
// Editor-first (0.3.0, 2026-12-25): the code-server workbench
// (127.0.0.1:8080, WPE surface) auto-opens on launch and on
// project switch in a single reused webd tab (the old tab is
// closed first — no tab-cap leak). If code-server/webd fails,
// an honest error + Retry shows AND a real editable fallback
// editor (TextInput + Save via write-base64) is one tap away,
// so editing never dead-ends.
// - Publish builds the .sevyn bundle; there is no
//   `sevyn store publish` verb yet, so the final Store submission
//   step is named plainly instead of invented.

import * as React from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SevynWebView } from "sevyn-web-view";
import { GamePanel } from "./GamePanel";
import { parseField, runCliAsync } from "./cli";
import { typeStyle, useTheme } from "./theme";
import type { ModeColors } from "./theme";
import {
  CODE_SERVER_URL,
  PROJECTS_ROOT,
  TEMPLATES,
  aiAskCommand,
  aiPromptFor,
  appendLog,
  buildCommand,
  codeStatusCommand,
  installCommand,
  listCommand,
  makeProject,
  mkdirCommand,
  parseProblems,
  problemCounts,
  runCommand,
  stepStatus,
  terminalCommand,
  catCommand, closeCommand, launchCommand, logFileCommand, logsCommand,
  closeWorkbenchCommand, openWorkbenchCommand, parseFileList, parseTabId, statCommand,
  verifyCommand, workbenchUrl, writeFileCommands,
} from "./code-lib";
import type { LogEntry, Problem, Project, TemplateId } from "./code-lib";

type BottomTab = "problems" | "terminal" | "output" | "game";

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function ToolbarButton(props: {
  label: string;
  onPress: () => void;
  colors: ModeColors;
  accentFill: string;
  primary?: boolean;
  disabled?: boolean;
}): React.ReactElement {
  const c = props.colors;
  const filled = props.primary === true;
  return (
    <Pressable
      accessibilityLabel={props.label}
      disabled={props.disabled === true}
      onPress={props.onPress}
      style={{
        backgroundColor: filled ? props.accentFill : c.elevated,
        borderWidth: 1,
        borderColor: filled ? props.accentFill : c.border,
        borderRadius: 8,
        paddingTop: 7,
        paddingBottom: 7,
        paddingLeft: 16,
        paddingRight: 16,
        marginLeft: 8,
        opacity: props.disabled === true ? 0.5 : 1,
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <Text
        style={{
          ...typeStyle("body"),
          color: filled ? "#FFFFFF" : c.textPrimary,
          fontWeight: "bold",
        }}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function SectionLabel(props: {
  text: string;
  colors: ModeColors;
}): React.ReactElement {
  return (
    <Text
      style={{
        ...typeStyle("caption"),
        color: props.colors.textMuted,
        fontWeight: "bold",
        letterSpacing: 1,
        marginBottom: 8,
      }}
    >
      {props.text}
    </Text>
  );
}

export function Code(): React.ReactElement {
  const theme = useTheme();
  const c = theme.colors;
  const accent = theme.accentFill;

  const [template, setTemplate] = React.useState<TemplateId>("hello");
  const [nameInput, setNameInput] = React.useState("Hello");
  const [project, setProject] = React.useState<Project>(() => {
    const r = makeProject("hello", "Hello");
    // "Hello" always validates; the fallback keeps TS honest.
    return "project" in r
      ? r.project
      : {
          id: "hello",
          name: "Hello",
          template: "hello",
          dir: PROJECTS_ROOT + "/hello",
          bundlePath: PROJECTS_ROOT + "/hello.sevyn",
          files: [],
        };
  });
  const [selectedFile, setSelectedFile] = React.useState("index.tsx");
  const [logs, setLogs] = React.useState<LogEntry[]>([
    {
      kind: "note",
      text: "Sevyn Code 0.6.0 — editor-first workbench, game tools (glTF viewer/assets/scene/play, physics/streaming inspector, hot reload, profiler, visual debug), Dev watch + Logs.",
    },
  ]);
  const [problems, setProblems] = React.useState<Problem[]>([]);
  const [bottomTab, setBottomTab] = React.useState<BottomTab>("output");
  const [busy, setBusy] = React.useState(false);
  const [status, setStatus] = React.useState("Ready");
  const [codeServer, setCodeServer] = React.useState("checking…");
  const [terminalInput, setTerminalInput] = React.useState("");
  const [aiInput, setAiInput] = React.useState("");
  const [aiOutput, setAiOutput] = React.useState<string | null>(null);
  const [workbenchTab, setWorkbenchTab] = React.useState<string | null>(null);
  const workbenchTabRef = React.useRef<string | null>(null);
  // Editor-first: workbench is the default editor, fallback is opt-in.
  const [editorMode, setEditorMode] = React.useState<"workbench" | "fallback">("workbench");
  const [workbenchError, setWorkbenchError] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState<string | null>(null);
  const [devWatch, setDevWatch] = React.useState(false);
  const [existing, setExisting] = React.useState<string[]>([]);
  const lastMtime = React.useRef("");

  const log = React.useCallback((kind: LogEntry["kind"], text: string) => {
    setLogs((prev) => appendLog(prev, { kind, text }));
  }, []);

  /** Run one sevyn CLI line, log it, return its exit code + output. */
  const exec = React.useCallback(
    async (command: string): Promise<{ code: number; out: string }> => {
      log("cmd", "$ " + command);
      try {
        const r = await runCliAsync(command);
        const out = r.out.trim();
        if (out !== "") log(r.code === 0 ? "out" : "err", out);
        return r;
      } catch (e) {
        const message = errorMessage(e);
        log("err", message);
        return { code: -1, out: message };
      }
    },
    [log],
  );

  const refreshCodeServer = React.useCallback(async () => {
    try {
      const r = await runCliAsync(codeStatusCommand());
      const running = parseField(r.out, "running");
      setCodeServer(
        running === "yes"
          ? "code-server running at " + CODE_SERVER_URL
          : "code-server not running (WPE surface pending P0)",
      );
    } catch (e) {
      setCodeServer("code-server status unavailable: " + errorMessage(e));
    }
  }, []);

  React.useEffect(() => {
    void refreshCodeServer();
  }, [refreshCodeServer]);

  const createProject = async (): Promise<void> => {
    const r = makeProject(template, nameInput);
    if ("error" in r) {
      setStatus(r.error);
      log("err", r.error);
      setBottomTab("output");
      return;
    }
    setProject(r.project);
    setSelectedFile("index.tsx");
    setProblems([]);
    setBusy(true);
    setStatus("Creating " + r.project.name + "…");
    await exec(mkdirCommand(PROJECTS_ROOT));
    const made = await exec(mkdirCommand(r.project.dir));
    let wrote = made.code === 0;
    if (wrote) {
      // Nested template files (game scene) need their dirs first.
      const dirs = new Set<string>();
      for (const f of r.project.files) {
        const slash = f.path.lastIndexOf("/");
        if (slash > 0) dirs.add(r.project.dir + "/" + f.path.slice(0, slash));
      }
      if (r.project.template === "game") {
        dirs.add(r.project.dir + "/assets");
        dirs.add(r.project.dir + "/assets/models");
        dirs.add(r.project.dir + "/assets/textures");
        dirs.add(r.project.dir + "/assets/sounds");
        dirs.add(r.project.dir + "/assets/scenes");
      }
      for (const dir of dirs) await exec(mkdirCommand(dir));
      for (const f of r.project.files) {
        for (const cmd of writeFileCommands(r.project.dir + "/" + f.path, f.content)) {
          const w = await exec(cmd);
          if (w.code !== 0) wrote = false;
        }
      }
    }
    setBusy(false);
    setStatus(wrote ? "Project written to " + r.project.dir : "Create failed for " + r.project.dir);
    log("note", wrote ? "Template files written to disk — Build/Run/workbench use the real files." : "Some template files failed to write; see Output.");
    setBottomTab("output");
  };

  const doBuild = async (): Promise<boolean> => {
    const r = await exec(buildCommand(project));
    const found = parseProblems(r.out);
    setProblems(found);
    if (found.length > 0) setBottomTab("problems");
    setStatus(stepStatus("build", r.code) + " — " + project.bundlePath);
    return r.code === 0;
  };

  const onBuild = async (): Promise<void> => {
    setBusy(true);
    await doBuild();
    setBusy(false);
  };

  const onRun = async (): Promise<void> => {
    setBusy(true);
    setStatus("Building " + project.name + "…");
    if (await doBuild()) {
      setStatus("Installing " + project.name + "…");
      const installed = await exec(installCommand(project));
      setStatus(stepStatus("install", installed.code));
      if (installed.code === 0) {
        const ran = await exec(launchCommand(project));
        if (ran.code === 0) setStatus(project.name + " is running");
        else {
          log("note", "Windowed launch unavailable (exit " + ran.code + ") — app installed; open it from the dock/launcher. Headless check: " + runCommand(project));
          setStatus("Installed — launch from dock (launch verb pending)");
        }
      }
    }
    setBusy(false);
  };

  const onPublish = async (): Promise<void> => {
    setBusy(true);
    setStatus("Building bundle for the Store…");
    if (await doBuild()) {
      await exec(verifyCommand(project));
      log(
        "note",
        "Bundle ready at " +
          project.bundlePath +
          ". One-click Store submission needs a sevyn store publish verb " +
          "(not built yet) — until then the bundle is published through " +
          "the Store catalog step. Nothing was submitted.",
      );
      setStatus("Bundle ready — Store submission verb pending");
      setBottomTab("output");
    }
    setBusy(false);
  };

  const onTerminal = async (): Promise<void> => {
    const r = terminalCommand(terminalInput);
    if ("error" in r) {
      log("err", r.error);
      setTerminalInput("");
      return;
    }
    setTerminalInput("");
    setBusy(true);
    await exec(r.command);
    setBusy(false);
  };

  const askAi = async (prompt: string): Promise<void> => {
    const command = aiAskCommand(prompt);
    if (command === null) {
      setAiOutput("Type a question first.");
      return;
    }
    setBusy(true);
    setAiOutput("Asking Sevyn AI…");
    const r = await exec(command);
    setAiOutput(
      r.code === 0 && r.out.trim() !== ""
        ? r.out.trim()
        : "AI unavailable (exit " +
            r.code +
            "). " +
            (r.out.trim() === "" ? "No reply from sevyn ai." : r.out.trim()),
    );
    setBusy(false);
  };

  const openWorkbench = React.useCallback(async (proj: Project): Promise<void> => {
    setEditorMode("workbench");
    setWorkbenchError(null);
    // Single reused tab: close the previous workbench tab first.
    if (workbenchTabRef.current !== null) {
      await runCliAsync(closeWorkbenchCommand(workbenchTabRef.current)).catch(() => null);
      workbenchTabRef.current = null;
      setWorkbenchTab(null);
    }
    const r = await exec(openWorkbenchCommand(proj));
    const id = parseTabId(r.out);
    if (id !== null) {
      workbenchTabRef.current = id;
      setWorkbenchTab(id);
      setStatus("Workbench: " + workbenchUrl(proj));
    } else {
      const msg = "Workbench failed to open — code-server/webd did not answer. " + r.out.trim();
      setWorkbenchError(msg);
      setStatus("Workbench unavailable — Retry, or use the fallback editor");
      log("err", msg);
    }
  }, [exec]);
  // Auto-open the editor on launch and whenever the project changes.
  const projectDir = project.dir;
  React.useEffect(() => {
    void openWorkbench(project);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectDir]);
  // Close our tab on unmount so webd tabs never leak.
  React.useEffect(() => () => {
    if (workbenchTabRef.current !== null) {
      void runCliAsync(closeWorkbenchCommand(workbenchTabRef.current)).catch(() => null);
    }
  }, []);
  const saveFallback = async (): Promise<void> => {
    if (file === undefined || draft === null) return;
    setBusy(true);
    let ok = true;
    for (const cmd of writeFileCommands(project.dir + "/" + file.path, draft)) {
      const w = await exec(cmd);
      if (w.code !== 0) ok = false;
    }
    if (ok) {
      setProject((prev) => ({ ...prev, files: prev.files.map((f) => f.path === file.path ? { ...f, content: draft } : f) }));
      setDraft(null);
      setStatus("Saved " + file.path);
    } else setStatus("Save failed for " + file.path + " — see Output");
    setBusy(false);
  };
  const showLogs = async (): Promise<void> => {
    setBusy(true); setBottomTab("output");
    const r = await exec(logsCommand(project));
    if (r.code !== 0) await exec(logFileCommand(project));
    setBusy(false);
  };
  const refreshExisting = async (): Promise<void> => {
    const r = await runCliAsync(listCommand(PROJECTS_ROOT));
    if (r.code === 0) setExisting(parseFileList(r.out).filter((n) => !n.endsWith(".sevyn")));
  };
  React.useEffect(() => { void refreshExisting(); }, []);
  const openExisting = async (id: string): Promise<void> => {
    setBusy(true);
    const dir = PROJECTS_ROOT + "/" + id;
    const man = await exec(catCommand(dir + "/manifest.json"));
    const idx = await exec(catCommand(dir + "/index.tsx"));
    let name = id;
    try { name = (JSON.parse(man.out) as { name?: string }).name ?? id; } catch { /* keep id */ }
    setProject({ id, name, template: "hello", dir, bundlePath: dir + ".sevyn",
      files: [{ path: "manifest.json", content: man.out }, { path: "index.tsx", content: idx.out }] });
    setSelectedFile("index.tsx"); setStatus("Opened " + dir); setBusy(false);
  };
  // Dev watch: poll index.tsx stat; rebuild+install+relaunch on change.
  React.useEffect(() => {
    if (!devWatch) return;
    const timer = setInterval(() => {
      void (async () => {
        const r = await runCliAsync(statCommand(project.dir + "/index.tsx"));
        if (r.code !== 0 || r.out === lastMtime.current) return;
        const first = lastMtime.current === "";
        lastMtime.current = r.out;
        if (first) return;
        log("note", "Dev watch: index.tsx changed — rebuilding…");
        if (await doBuild()) {
          await exec(closeCommand(project));
          const inst = await exec(installCommand(project));
          if (inst.code === 0) await exec(launchCommand(project));
        }
      })();
    }, 3000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [devWatch, project]);
  const counts = problemCounts(problems);
  const file =
    project.files.find((f) => f.path === selectedFile) ?? project.files[0];

  const bottomTabButton = (
    tab: BottomTab,
    label: string,
  ): React.ReactElement => (
    <Pressable
      accessibilityLabel={label}
      onPress={() => setBottomTab(tab)}
      style={{
        paddingTop: 6,
        paddingBottom: 6,
        paddingLeft: 12,
        paddingRight: 12,
        borderRadius: 6,
        marginRight: 6,
        backgroundColor: bottomTab === tab ? c.elevated : c.surface,
        borderWidth: 1,
        borderColor: bottomTab === tab ? accent : c.border,
      }}
    >
      <Text
        style={{
          ...typeStyle("body"),
          color: bottomTab === tab ? c.textPrimary : c.textSecondary,
          fontWeight: bottomTab === tab ? "bold" : "normal",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      {/* Toolbar */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 12,
          paddingBottom: 12,
          backgroundColor: c.surface,
          borderBottomWidth: 1,
          borderColor: c.border,
        }}
      >
        <View
          style={{
            width: 36,
            height: 36,
            borderRadius: 9,
            backgroundColor: accent,
            justifyContent: "center",
            alignItems: "center",
            marginRight: 12,
          }}
        >
          <Text style={{ color: "#FFFFFF", fontSize: 15, fontWeight: "bold" }}>
            {"</>"}
          </Text>
        </View>
        <View style={{ flex: 1 }}>
          <Text
            style={{
              ...typeStyle("title3"),
              color: c.textPrimary,
              fontWeight: "bold",
            }}
          >
            Sevyn Code
          </Text>
          <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
            {project.name + "  ·  " + project.dir + "  ·  " + codeServer}
          </Text>
        </View>
        <ToolbarButton
          label="Build"
          colors={c}
          accentFill={accent}
          disabled={busy}
          onPress={() => void onBuild()}
        />
        <ToolbarButton
          label="Run"
          colors={c}
          accentFill={accent}
          primary
          disabled={busy}
          onPress={() => void onRun()}
        />
        <ToolbarButton label={editorMode === "workbench" ? "Fallback editor" : "Workbench"} colors={c} accentFill={accent} disabled={busy}
          onPress={() => { if (editorMode === "workbench") { setDraft(null); setEditorMode("fallback"); } else void openWorkbench(project); }} />
        <ToolbarButton label={devWatch ? "Dev: on" : "Dev"} colors={c} accentFill={accent} disabled={busy}
          onPress={() => { lastMtime.current = ""; setDevWatch(!devWatch); setStatus(!devWatch ? "Dev watch on — save index.tsx to rebuild+relaunch" : "Dev watch off"); }} />
        <ToolbarButton label="Logs" colors={c} accentFill={accent} disabled={busy} onPress={() => void showLogs()} />
        <ToolbarButton
          label="Publish"
          colors={c}
          accentFill={accent}
          disabled={busy}
          onPress={() => void onPublish()}
        />
      </View>

      {/* Honest phase banner */}
      <View
        style={{
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 8,
          paddingBottom: 8,
          backgroundColor: c.sunken,
          borderBottomWidth: 1,
          borderColor: c.border,
        }}
      >
        <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
          0.6.0 — Editor-first workbench + Game panel: glTF model viewer,
          asset browser/cook, scene + physics/streaming inspector, hot
          reload, profiler, visual debug, play-in-editor on the wgpu
          surface. Fallback editor stays one tap away.
        </Text>
      </View>

      {/* Body: explorer | editor | AI */}
      <View style={{ flex: 1, flexDirection: "row" }}>
        {/* Explorer */}
        <View
          style={{
            width: 240,
            backgroundColor: c.surface,
            borderRightWidth: 1,
            borderColor: c.border,
            padding: 14,
          }}
        >
          <ScrollView style={{ flex: 1 }}>
            <SectionLabel text="NEW PROJECT" colors={c} />
            {TEMPLATES.map((t) => (
              <Pressable
                key={t.id}
                accessibilityLabel={"Template " + t.name}
                onPress={() => setTemplate(t.id)}
                style={{
                  padding: 10,
                  borderRadius: 8,
                  marginBottom: 8,
                  backgroundColor: template === t.id ? c.elevated : c.sunken,
                  borderWidth: 1,
                  borderColor: template === t.id ? accent : c.border,
                }}
              >
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: c.textPrimary,
                    fontWeight: "bold",
                  }}
                >
                  {t.name}
                </Text>
                <Text
                  style={{ ...typeStyle("caption"), color: c.textSecondary }}
                >
                  {t.blurb}
                </Text>
              </Pressable>
            ))}
            <TextInput
              value={nameInput}
              onChangeText={setNameInput}
              placeholder="App name"
              autoCapitalize="words"
              style={{
                ...typeStyle("body"),
                color: c.textPrimary,
                backgroundColor: c.sunken,
                borderWidth: 1,
                borderColor: c.border,
                borderRadius: 8,
                padding: 10,
                marginBottom: 8,
              }}
            />
            <Pressable
              accessibilityLabel="Create project"
              disabled={busy}
              onPress={() => void createProject()}
              style={{
                backgroundColor: accent,
                borderRadius: 8,
                paddingTop: 9,
                paddingBottom: 9,
                alignItems: "center",
                opacity: busy ? 0.5 : 1,
                marginBottom: 18,
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  color: "#FFFFFF",
                  fontWeight: "bold",
                }}
              >
                Create project
              </Text>
            </Pressable>

            <SectionLabel text="OPEN EXISTING" colors={c} />
            {existing.length === 0 ? (
              <Text style={{ ...typeStyle("caption"), color: c.textMuted, marginBottom: 12 }}>No projects in /data/Projects yet.</Text>
            ) : existing.map((id) => (
              <Pressable key={id} accessibilityLabel={"Open project " + id} disabled={busy}
                onPress={() => void openExisting(id)}
                style={{ paddingTop: 6, paddingBottom: 6, paddingLeft: 10, borderRadius: 6, marginBottom: 4, backgroundColor: c.sunken, borderWidth: 1, borderColor: c.border }}>
                <Text style={{ ...typeStyle("body"), color: c.textPrimary }}>{id}</Text>
              </Pressable>
            ))}
            <View style={{ height: 12 }} />
            <SectionLabel text="EXPLORER" colors={c} />
            <Text
              style={{
                ...typeStyle("body"),
                color: c.textPrimary,
                fontWeight: "bold",
                marginBottom: 6,
              }}
            >
              {project.id + "/"}
            </Text>
            {project.files.map((f) => (
              <Pressable
                key={f.path}
                accessibilityLabel={"Open " + f.path}
                onPress={() => { setDraft(null); setSelectedFile(f.path); }}
                style={{
                  paddingTop: 6,
                  paddingBottom: 6,
                  paddingLeft: 14,
                  paddingRight: 8,
                  borderRadius: 6,
                  backgroundColor:
                    file !== undefined && f.path === file.path
                      ? c.elevated
                      : c.surface,
                }}
              >
                <Text
                  style={{
                    ...typeStyle("body"),
                    color:
                      file !== undefined && f.path === file.path
                        ? c.textPrimary
                        : c.textSecondary,
                  }}
                >
                  {f.path}
                </Text>
              </Pressable>
            ))}
            <Pressable
              accessibilityLabel="List project folder on device"
              disabled={busy}
              onPress={() => {
                setBusy(true);
                void exec(listCommand(project.dir)).then(() => setBusy(false));
                setBottomTab("output");
              }}
              style={{ paddingTop: 10, paddingLeft: 14 }}
            >
              <Text style={{ ...typeStyle("caption"), color: accent }}>
                List folder on device
              </Text>
            </Pressable>
          </ScrollView>
        </View>

        {/* Editor surface */}
        <View style={{ flex: 1, backgroundColor: c.appBody }}>
          <View
            style={{
              flexDirection: "row",
              paddingLeft: 12,
              paddingTop: 8,
              borderBottomWidth: 1,
              borderColor: c.border,
              backgroundColor: c.surface,
            }}
          >
            {project.files.map((f) => (
              <Pressable
                key={f.path}
                accessibilityLabel={"Tab " + f.path}
                onPress={() => { setDraft(null); setSelectedFile(f.path); }}
                style={{
                  paddingTop: 6,
                  paddingBottom: 6,
                  paddingLeft: 12,
                  paddingRight: 12,
                  marginRight: 4,
                  borderRadius: 6,
                  backgroundColor:
                    file !== undefined && f.path === file.path
                      ? c.appBody
                      : c.sunken,
                  borderWidth: 1,
                  borderColor: c.border,
                }}
              >
                <Text style={{ ...typeStyle("body"), color: c.textPrimary }}>
                  {f.path}
                </Text>
              </Pressable>
            ))}
          </View>
          {editorMode === "workbench" ? (
            workbenchTab !== null ? (
              <SevynWebView tabId={workbenchTab} style={{ flex: 1 }} />
            ) : (
              <View style={{ flex: 1, justifyContent: "center", alignItems: "center", padding: 32 }}>
                <Text style={{ ...typeStyle("title3"), color: c.textPrimary, fontWeight: "bold", textAlign: "center" }}>
                  {workbenchError === null ? "Opening workbench…" : "Workbench unavailable"}
                </Text>
                <Text style={{ ...typeStyle("body"), color: c.textSecondary, textAlign: "center", marginTop: 8 }}>
                  {workbenchError === null
                    ? "Loading code-server at " + CODE_SERVER_URL + " — " + codeServer
                    : workbenchError}
                </Text>
                {workbenchError !== null ? (
                  <View style={{ flexDirection: "row", marginTop: 20 }}>
                    <ToolbarButton label="Retry workbench" colors={c} accentFill={accent} primary disabled={busy}
                      onPress={() => void openWorkbench(project)} />
                    <ToolbarButton label="Use fallback editor" colors={c} accentFill={accent} disabled={busy}
                      onPress={() => { setDraft(null); setEditorMode("fallback"); }} />
                  </View>
                ) : null}
              </View>
            )
          ) : (
            <View style={{ flex: 1 }}>
              <TextInput
                value={draft ?? (file === undefined ? "" : file.content)}
                onChangeText={setDraft}
                multiline
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="No file selected."
                style={{ flex: 1, fontSize: 13, lineHeight: 19, color: c.textPrimary, backgroundColor: c.appBody, padding: 16 }}
              />
              <View style={{ flexDirection: "row", alignItems: "center", padding: 10, borderTopWidth: 1, borderColor: c.border, backgroundColor: c.surface }}>
                <Text style={{ ...typeStyle("caption"), color: c.textSecondary, flex: 1 }}>
                  {file === undefined ? "No file selected." : project.dir + "/" + file.path + (draft !== null && draft !== file.content ? "  ·  unsaved changes" : "")}
                </Text>
                <ToolbarButton label="Save" colors={c} accentFill={accent} primary
                  disabled={busy || file === undefined || draft === null || draft === file.content}
                  onPress={() => void saveFallback()} />
              </View>
            </View>
          )}
          <View
            style={{
              paddingLeft: 16,
              paddingRight: 16,
              paddingTop: 8,
              paddingBottom: 8,
              borderTopWidth: 1,
              borderColor: c.border,
              backgroundColor: c.sunken,
            }}
          >
            <Text style={{ ...typeStyle("caption"), color: c.textMuted }}>
              {editorMode === "workbench"
                ? "Workbench = code-server in a WPE surface. Build / Run / Dev / Logs / Publish call the real sevyn CLI."
                : "Fallback editor — Save writes the real file on disk."}
            </Text>
          </View>
        </View>

        {/* AI panel */}
        <View
          style={{
            width: 260,
            backgroundColor: c.surface,
            borderLeftWidth: 1,
            borderColor: c.border,
            padding: 14,
          }}
        >
          <SectionLabel text="SEVYN AI" colors={c} />
          <TextInput
            value={aiInput}
            onChangeText={setAiInput}
            placeholder="Ask, or describe an app…"
            multiline
            style={{
              ...typeStyle("body"),
              color: c.textPrimary,
              backgroundColor: c.sunken,
              borderWidth: 1,
              borderColor: c.border,
              borderRadius: 8,
              padding: 10,
              minHeight: 64,
              marginBottom: 8,
            }}
          />
          <View style={{ flexDirection: "row", marginBottom: 8 }}>
            <Pressable
              accessibilityLabel="Ask AI"
              disabled={busy}
              onPress={() => void askAi(aiInput)}
              style={{
                flex: 1,
                backgroundColor: accent,
                borderRadius: 8,
                paddingTop: 8,
                paddingBottom: 8,
                alignItems: "center",
                marginRight: 6,
                opacity: busy ? 0.5 : 1,
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  color: "#FFFFFF",
                  fontWeight: "bold",
                }}
              >
                Ask
              </Text>
            </Pressable>
            <Pressable
              accessibilityLabel="Generate app with AI"
              disabled={busy}
              onPress={() => void askAi(aiPromptFor("generate", aiInput))}
              style={{
                flex: 1,
                backgroundColor: c.elevated,
                borderWidth: 1,
                borderColor: c.border,
                borderRadius: 8,
                paddingTop: 8,
                paddingBottom: 8,
                alignItems: "center",
                opacity: busy ? 0.5 : 1,
              }}
            >
              <Text style={{ ...typeStyle("body"), color: c.textPrimary }}>
                Generate
              </Text>
            </Pressable>
          </View>
          <View style={{ flexDirection: "row", marginBottom: 12 }}>
            <Pressable
              accessibilityLabel="Explain current file with AI"
              disabled={busy}
              onPress={() =>
                void askAi(
                  aiPromptFor(
                    "explain",
                    (file === undefined ? "index.tsx" : file.path) +
                      " of the " +
                      project.name +
                      " app",
                  ),
                )
              }
              style={{
                flex: 1,
                backgroundColor: c.elevated,
                borderWidth: 1,
                borderColor: c.border,
                borderRadius: 8,
                paddingTop: 8,
                paddingBottom: 8,
                alignItems: "center",
                marginRight: 6,
                opacity: busy ? 0.5 : 1,
              }}
            >
              <Text style={{ ...typeStyle("body"), color: c.textPrimary }}>
                Explain file
              </Text>
            </Pressable>
            <Pressable
              accessibilityLabel="Fix problems with AI"
              disabled={busy}
              onPress={() =>
                void askAi(
                  aiPromptFor(
                    "fix",
                    problems.length === 0
                      ? "no problems reported yet for " + project.name
                      : problems.map((p) => p.message).join(" "),
                  ),
                )
              }
              style={{
                flex: 1,
                backgroundColor: c.elevated,
                borderWidth: 1,
                borderColor: c.border,
                borderRadius: 8,
                paddingTop: 8,
                paddingBottom: 8,
                alignItems: "center",
                opacity: busy ? 0.5 : 1,
              }}
            >
              <Text style={{ ...typeStyle("body"), color: c.textPrimary }}>
                Fix problems
              </Text>
            </Pressable>
          </View>
          <ScrollView style={{ flex: 1 }}>
            <Text style={{ ...typeStyle("body"), color: c.textSecondary }}>
              {aiOutput === null
                ? "Explain, fix, or generate — answers come from the Sevyn AI sidebar backend (sevyn ai ask)."
                : aiOutput}
            </Text>
          </ScrollView>
        </View>
      </View>

      {/* Bottom panel: Problems / Terminal / Output */}
      <View
        style={{
          height: bottomTab === "game" ? 470 : 190,
          backgroundColor: c.surface,
          borderTopWidth: 1,
          borderColor: c.border,
          paddingLeft: 14,
          paddingRight: 14,
          paddingTop: 10,
          paddingBottom: 10,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            marginBottom: 8,
          }}
        >
          {bottomTabButton(
            "problems",
            "Problems" +
              (problems.length > 0
                ? " (" +
                  counts.errors +
                  " errors, " +
                  counts.warnings +
                  " warnings)"
                : ""),
          )}
          {bottomTabButton("game", "Game")}
          {bottomTabButton("terminal", "Terminal")}
          {bottomTabButton("output", "Output")}
          <View style={{ flex: 1 }} />
          <Text style={{ ...typeStyle("caption"), color: c.textSecondary }}>
            {busy ? "Working…  " : ""}
            {status}
          </Text>
        </View>

        {bottomTab === "game" ? (
          <GamePanel
            project={project}
            colors={c}
            accentFill={accent}
            exec={exec}
            log={log}
          />
        ) : bottomTab === "problems" ? (
          <ScrollView style={{ flex: 1 }}>
            {problems.length === 0 ? (
              <Text style={{ ...typeStyle("body"), color: c.textSecondary }}>
                No problems reported. Build output errors and warnings land here
                with file and line when the CLI provides them.
              </Text>
            ) : (
              problems.map((p, i) => (
                <Text
                  key={i}
                  style={{
                    ...typeStyle("body"),
                    color: p.severity === "error" ? "#E5484D" : "#F59E0B",
                    paddingTop: 3,
                    paddingBottom: 3,
                  }}
                >
                  {(p.severity === "error" ? "Error  " : "Warning  ") +
                    (p.file === null
                      ? ""
                      : p.file +
                        (p.line === null ? "" : ":" + p.line) +
                        (p.column === null ? "" : ":" + p.column) +
                        "  ") +
                    p.message}
                </Text>
              ))
            )}
          </ScrollView>
        ) : bottomTab === "terminal" ? (
          <View style={{ flex: 1 }}>
            <ScrollView style={{ flex: 1 }}>
              {logs.map((entry, i) => (
                <Text
                  key={i}
                  style={{
                    fontSize: 13,
                    lineHeight: 18,
                    color:
                      entry.kind === "err"
                        ? "#E5484D"
                        : entry.kind === "cmd"
                          ? c.textPrimary
                          : c.textSecondary,
                  }}
                >
                  {entry.text}
                </Text>
              ))}
            </ScrollView>
            <View
              style={{
                flexDirection: "row",
                marginTop: 8,
                alignItems: "center",
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  color: accent,
                  fontWeight: "bold",
                  marginRight: 8,
                }}
              >
                sevyn
              </Text>
              <TextInput
                value={terminalInput}
                onChangeText={setTerminalInput}
                onSubmitEditing={() => void onTerminal()}
                placeholder="app run hello"
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="go"
                style={{
                  ...typeStyle("body"),
                  flex: 1,
                  color: c.textPrimary,
                  backgroundColor: c.sunken,
                  borderWidth: 1,
                  borderColor: c.border,
                  borderRadius: 8,
                  padding: 9,
                }}
              />
              <ToolbarButton
                label="Run command"
                colors={c}
                accentFill={accent}
                disabled={busy}
                onPress={() => void onTerminal()}
              />
            </View>
            <Text
              style={{
                ...typeStyle("caption"),
                color: c.textMuted,
                marginTop: 6,
              }}
            >
              Integrated terminal = sevyn CLI only. No Linux shell.
            </Text>
          </View>
        ) : (
          <ScrollView style={{ flex: 1 }}>
            {logs.map((entry, i) => (
              <Text
                key={i}
                style={{
                  fontSize: 13,
                  lineHeight: 18,
                  color:
                    entry.kind === "err"
                      ? "#E5484D"
                      : entry.kind === "cmd"
                        ? c.textPrimary
                        : c.textSecondary,
                }}
              >
                {entry.text}
              </Text>
            ))}
          </ScrollView>
        )}
      </View>
    </View>
  );
}
