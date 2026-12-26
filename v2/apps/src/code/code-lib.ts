// Sevyn Code — pure IDE logic (no host calls, no React).
//
// Code.tsx renders and wires cli.exec; this file decides: project
// templates (manifest.json + RN entry), the exact `sevyn` CLI
// command lines Build/Run/Publish run, Problems parsing from build
// output, and the integrated-terminal guard (the terminal IS the
// sevyn CLI — locked 2026-09-26, no Linux shell, so shell
// metacharacters never reach cli.exec).
//
// CLI verbs used here are only ones verified to exist:
//   sevyn app build <src-dir> --out <bundle.sevyn>   (#213)
//   sevyn app install <bundle.sevyn>                 (#213/#217)
//   sevyn app run <app-id>
//   sevyn files mkdir <path>
//   sevyn files list <path>
//   sevyn code status        (prints "running: yes/no")
//   sevyn ai ask <prompt>    (AI sidebar backend, #508)
// 0.2.0: template files are written to disk via
// `sevyn files write-base64`/`append-base64` (verified in sevyn.c),
// the code-server workbench embeds via SevynWebView + `sevyn web
// open-tab` (browser permission), Run launches windowed via
// `sevyn app launch` (Slice A; honest fallback if absent), Logs
// reads `sevyn app logs` / /data/logs/<id>.log, Dev watch polls
// source mtimes and rebuilds+relaunches on change. There is still
// NO `sevyn store publish` verb, so Publish builds+verifies the
// bundle and reports the honest next step.

export const PROJECTS_ROOT = "/data/Projects";
export const CODE_SERVER_URL = "http://127.0.0.1:8080";

export type TemplateId = "hello" | "counter" | "list" | "game";

export interface TemplateDef {
  id: TemplateId;
  name: string;
  blurb: string;
}

export const TEMPLATES: TemplateDef[] = [
  {
    id: "hello",
    name: "Hello SevynOS",
    blurb: "One screen, one greeting — the smallest real app.",
  },
  {
    id: "counter",
    name: "Counter",
    blurb: "State and buttons: tap to count, reset to zero.",
  },
  {
    id: "list",
    name: "List",
    blurb: "Text input plus a growing list — forms in miniature.",
  },
  {
    id: "game",
    name: "Game (glTF)",
    blurb:
      "Native engine scene: glTF models on the wgpu surface, asset cook, play-in-editor.",
  },
];

export interface ProjectFile {
  path: string;
  content: string;
}

export interface Project {
  id: string;
  name: string;
  template: TemplateId;
  dir: string;
  bundlePath: string;
  files: ProjectFile[];
}

/** "My Cool App!" -> "my-cool-app". Empty when nothing usable remains. */
export function slugifyAppId(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 48)
    .replace(/-+$/g, "");
}

/**
 * App ids become directory names and CLI arguments, so they stay in
 * a conservative charset: lowercase letters, digits, hyphens, not
 * starting with a digit or hyphen. Reserved ids (the shell and the
 * Terminal recovery path, plus this app) can never be scaffolded.
 */
export const RESERVED_IDS: readonly string[] = [
  "shell",
  "terminal",
  "code",
  "store",
  "settings",
  "files",
  "browser",
];

export function validateAppId(id: string): string | null {
  if (id === "") return "Give the app a name first.";
  if (!/^[a-z][a-z0-9-]*$/.test(id))
    return "App id must start with a letter and use only lowercase letters, digits and hyphens.";
  if (id.length < 2) return "App id is too short (2+ characters).";
  if (RESERVED_IDS.includes(id))
    return '"' + id + '" is a system app id — pick another name.';
  return null;
}

export function projectDir(id: string): string {
  return PROJECTS_ROOT + "/" + id;
}

export function bundlePathFor(id: string): string {
  return PROJECTS_ROOT + "/" + id + ".sevyn";
}

function manifestJson(id: string, name: string, template?: TemplateId): string {
  return (
    JSON.stringify(
      {
        color: template === "game" ? "#f97316" : "#5B5BD6",
        glyph: name.charAt(0).toUpperCase() || "A",
        id,
        name,
        permissions: template === "game" ? ["game", "gamepad", "cli.exec"] : [],
        renderer: "fabric",
        singleInstance: false,
        version: "0.1.0",
      },
      null,
      2,
    ) + "\n"
  );
}

function entryTsx(template: TemplateId, id: string, name: string): string {
  const head =
    "// " +
    name +
    " — built with Sevyn Code.\n" +
    "// Edit this file, then Build / Run from the Sevyn Code toolbar.\n\n" +
    'import * as React from "react";\n';
  const register = '\nAppRegistry.registerComponent("' + id + '", () => App);\n';
  if (template === "counter") {
    return (
      head +
      'import { AppRegistry, Pressable, Text, View } from "react-native";\n\n' +
      "function App(): React.ReactElement {\n" +
      "  const [count, setCount] = React.useState(0);\n" +
      "  return (\n" +
      '    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32 }}>\n' +
      '      <Text style={{ fontSize: 28, fontWeight: "bold" }}>' +
      name +
      "</Text>\n" +
      "      <Text style={{ fontSize: 64, marginTop: 16 }}>{count}</Text>\n" +
      '      <Pressable onPress={() => setCount(count + 1)} style={{ marginTop: 24, padding: 14, borderRadius: 10, backgroundColor: "#5B5BD6" }}>\n' +
      '        <Text style={{ color: "#FFFFFF", fontSize: 17 }}>Count up</Text>\n' +
      "      </Pressable>\n" +
      "      <Pressable onPress={() => setCount(0)} style={{ marginTop: 12, padding: 10 }}>\n" +
      "        <Text style={{ fontSize: 15 }}>Reset</Text>\n" +
      "      </Pressable>\n" +
      "    </View>\n" +
      "  );\n" +
      "}\n" +
      register
    );
  }
  if (template === "list") {
    return (
      head +
      'import { AppRegistry, Pressable, ScrollView, Text, TextInput, View } from "react-native";\n\n' +
      "function App(): React.ReactElement {\n" +
      '  const [draft, setDraft] = React.useState("");\n' +
      "  const [items, setItems] = React.useState<string[]>([]);\n" +
      "  const add = (): void => {\n" +
      "    const text = draft.trim();\n" +
      '    if (text === "") return;\n' +
      "    setItems([...items, text]);\n" +
      '    setDraft("");\n' +
      "  };\n" +
      "  return (\n" +
      "    <View style={{ flex: 1, padding: 24 }}>\n" +
      '      <Text style={{ fontSize: 28, fontWeight: "bold" }}>' +
      name +
      "</Text>\n" +
      '      <View style={{ flexDirection: "row", marginTop: 16 }}>\n' +
      "        <TextInput\n" +
      "          value={draft}\n" +
      "          onChangeText={setDraft}\n" +
      '          placeholder="Add an item…"\n' +
      "          style={{ flex: 1, fontSize: 16, padding: 12, borderWidth: 1, borderRadius: 10 }}\n" +
      "        />\n" +
      '        <Pressable onPress={add} style={{ marginLeft: 10, padding: 12, borderRadius: 10, backgroundColor: "#5B5BD6", justifyContent: "center" }}>\n' +
      '          <Text style={{ color: "#FFFFFF", fontSize: 16 }}>Add</Text>\n' +
      "        </Pressable>\n" +
      "      </View>\n" +
      "      <ScrollView style={{ flex: 1, marginTop: 16 }}>\n" +
      "        {items.map((item, i) => (\n" +
      "          <Text key={i} style={{ fontSize: 17, paddingTop: 8, paddingBottom: 8 }}>\n" +
      "            {item}\n" +
      "          </Text>\n" +
      "        ))}\n" +
      "      </ScrollView>\n" +
      "    </View>\n" +
      "  );\n" +
      "}\n" +
      register
    );
  }
  if (template === "game") {
    return (
      head +
      'import { AppRegistry, Text, View, useWindowDimensions } from "react-native";\n' +
      'import { SevynGameView } from "sevyn-game-view";\n' +
      'import { frameJson, modelAssetPath } from "@sevynos/game-engine";\n\n' +
      "// Scene: assets/scenes/main.scene.json places the coin\n" +
      "// model; drop a real .glb at assets/models/coin.glb (or\n" +
      "// edit the scene), cook from Sevyn Code's Game panel,\n" +
      "// then Build. The daemon renders glTF textured with\n" +
      "// depth; a missing model is labeled, never faked.\n" +
      "function App(): React.ReactElement {\n" +
      "  const dims = useWindowDimensions();\n" +
      '  const [label, setLabel] = React.useState("glTF scene");\n' +
      "  const width = Math.max(320, dims.width - 48);\n" +
      "  const height = Math.max(320, dims.height - 160);\n" +
      "  React.useEffect(() => {\n" +
      "    let tick = 0;\n" +
      "    const timer = setInterval(() => {\n" +
      "      tick += 1;\n" +
      "      const spin = tick / 24;\n" +
      '      const coin = modelAssetPath("' +
      id +
      '", "coin.glb");\n' +
      "      try {\n" +
      "        const reply = Sevyn.gameRender(1, frameJson(\n" +
      '          [{ x: 0, y: 0, w: width, h: height, color: "#87ceeb", radius: 0, z: -100, material: 4, phase: 0 }],\n' +
      "          width, height,\n" +
      "          [{ model: coin, pos: [0, 0.9, -8], rotY: spin },\n" +
      "           { model: coin, pos: [2.2, 0.9, -14], rotY: spin + 1.2 }],\n" +
      "          { eye: [0, 3.2, 9], target: [0, 0.8, -6], fov: 55 }));\n" +
      '        if (!reply.ok) setLabel("Model not rendered: " + (reply.error ?? "unknown"));\n' +
      "      } catch (e) {\n" +
      '        setLabel("wgpu surface unavailable: " + String(e));\n' +
      "      }\n" +
      "    }, 42);\n" +
      "    return () => clearInterval(timer);\n" +
      "  }, [width, height]);\n" +
      "  return (\n" +
      "    <View style={{ flex: 1, padding: 24 }}>\n" +
      '      <Text style={{ fontSize: 24, fontWeight: "bold" }}>' +
      name +
      "</Text>\n" +
      "      <Text style={{ fontSize: 14, marginTop: 4, marginBottom: 12 }}>{label}</Text>\n" +
      '      <SevynGameView surfaceId={1} style={{ width, height, borderRadius: 12, overflow: "hidden" }} />\n' +
      "    </View>\n" +
      "  );\n" +
      "}\n" +
      register
    );
  }
  return (
    head +
    'import { AppRegistry, Text, View } from "react-native";\n\n' +
    "function App(): React.ReactElement {\n" +
    "  return (\n" +
    '    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32 }}>\n' +
    '      <Text style={{ fontSize: 32, fontWeight: "bold", textAlign: "center" }}>\n' +
    "        Hello, SevynOS\n" +
    "      </Text>\n" +
    '      <Text style={{ fontSize: 17, marginTop: 12, textAlign: "center" }}>\n' +
    "        " +
    name +
    " is running. Edit index.tsx and press Run again.\n" +
    "      </Text>\n" +
    "    </View>\n" +
    "  );\n" +
    "}\n" +
    register
  );
}

function readmeMd(name: string, id: string): string {
  return (
    "# " +
    name +
    "\n\nA SevynOS app scaffolded by Sevyn Code.\n\n" +
    "- `manifest.json` — app identity (id `" +
    id +
    "`)\n" +
    "- `index.tsx` — React Native entry, registered as `" +
    id +
    "`\n\n" +
    "Build: `sevyn app build " +
    projectDir(id) +
    " --out " +
    bundlePathFor(id) +
    "`\n" +
    "Install: `sevyn app install " +
    bundlePathFor(id) +
    "`\n" +
    "Run: `sevyn app run " +
    id +
    "`\n"
  );
}

/** Generate a complete template project (manifest + RN entry + README). */
export function makeProject(
  template: TemplateId,
  rawName: string,
): { project: Project } | { error: string } {
  const name = rawName.trim();
  if (name === "") return { error: "Give the app a name first." };
  const id = slugifyAppId(name);
  const problem = validateAppId(id);
  if (problem !== null) return { error: problem };
  return {
    project: {
      id,
      name,
      template,
      dir: projectDir(id),
      bundlePath: bundlePathFor(id),
      files:
        template === "game"
          ? [
              { path: "manifest.json", content: manifestJson(id, name, template) },
              { path: "index.tsx", content: entryTsx(template, id, name) },
              { path: "assets/scenes/main.scene.json", content: defaultSceneJson() },
              { path: "README.md", content: readmeMd(name, id) },
            ]
          : [
              { path: "manifest.json", content: manifestJson(id, name, template) },
              { path: "index.tsx", content: entryTsx(template, id, name) },
              { path: "README.md", content: readmeMd(name, id) },
            ],
    },
  };
}

// ---------------------------------------------------------------------------
// CLI command lines (exact strings handed to cli.exec)
// ---------------------------------------------------------------------------

export function mkdirCommand(dir: string): string {
  return "sevyn files mkdir " + dir;
}

export function listCommand(dir: string): string {
  return "sevyn files list " + dir;
}

export function buildCommand(project: Project): string {
  return "sevyn app build " + project.dir + " --out " + project.bundlePath;
}

export function installCommand(project: Project): string {
  return "sevyn app install " + project.bundlePath;
}

export function runCommand(project: Project): string {
  return "sevyn app run " + project.id;
}

export function codeStatusCommand(): string {
  return "sevyn code status";
}

/**
 * AI prompt -> one cli.exec line. The prompt is user text, so it is
 * flattened to one line and stripped of shell metacharacters and
 * quotes before it can ride the command line — cli.exec takes a
 * single cmdline string, and the AI must never become a shell.
 */
export function sanitizePrompt(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/["'`$\\;|&<>(){}[\]*?!#~]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 500);
}

export function aiAskCommand(prompt: string): string | null {
  const clean = sanitizePrompt(prompt);
  if (clean === "") return null;
  return "sevyn ai ask " + clean;
}

export function aiPromptFor(
  action: "explain" | "fix" | "generate",
  context: string,
): string {
  const ctx = sanitizePrompt(context);
  if (action === "explain")
    return "Explain this SevynOS React Native code simply: " + ctx;
  if (action === "fix")
    return "Fix this SevynOS app build problem and show the corrected code: " + ctx;
  return "Generate a small SevynOS React Native app: " + ctx;
}

// ---------------------------------------------------------------------------
// Integrated terminal = sevyn CLI only
// ---------------------------------------------------------------------------

export type TerminalResult = { command: string } | { error: string };

const SHELL_META = /[;|&<>(){}$`\\"'*\n\r]/;

/**
 * Turn one typed terminal line into a cli.exec command line, or
 * refuse it. Accepts "app run hello" and "sevyn app run hello";
 * refuses shell syntax outright — there is no Linux shell behind
 * this terminal (locked), only the sevyn CLI.
 */
export function terminalCommand(raw: string): TerminalResult {
  const line = raw.trim();
  if (line === "") return { error: "Type a sevyn command, e.g. app run hello" };
  if (SHELL_META.test(line))
    return {
      error: "Shell syntax is not available — this terminal runs sevyn commands only.",
    };
  const body = line.startsWith("sevyn ") ? line.slice(6).trim() : line;
  if (body === "" || body === "sevyn")
    return { error: "Type a sevyn command, e.g. app run hello" };
  if (!/^[a-z0-9][a-z0-9 ._\-/:=]*$/i.test(body))
    return { error: "That does not look like a sevyn command." };
  return { command: "sevyn " + body };
}

// ---------------------------------------------------------------------------
// Problems panel: parse build/install output
// ---------------------------------------------------------------------------

export interface Problem {
  severity: "error" | "warning";
  file: string | null;
  line: number | null;
  column: number | null;
  message: string;
}

const LOCATED = /^(.+?\.(?:tsx?|jsx?|json|md)):(\d+)(?::(\d+))?\s*[-:]?\s*(.*)$/;
const SEVERITY = /\b(error|warning|warn|failed|failure)\b/i;

/**
 * Extract Problems from CLI output. Located lines
 * (index.tsx:12:5 message) keep their location; unlocated
 * error/warning lines still surface. Clean output -> no problems,
 * never invented ones.
 */
export function parseProblems(output: string): Problem[] {
  const problems: Problem[] = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (line === "") continue;
    const sev = line.match(SEVERITY);
    const located = line.match(LOCATED);
    if (located !== null && (sev !== null || located[4] !== "")) {
      const word = sev === null ? "error" : sev[1].toLowerCase();
      problems.push({
        severity: word.startsWith("warn") ? "warning" : "error",
        file: located[1],
        line: parseInt(located[2], 10),
        column: located[3] === undefined ? null : parseInt(located[3], 10),
        message: located[4] === "" ? line : located[4],
      });
    } else if (sev !== null) {
      const word = sev[1].toLowerCase();
      problems.push({
        severity: word.startsWith("warn") ? "warning" : "error",
        file: null,
        line: null,
        column: null,
        message: line,
      });
    }
  }
  return problems;
}

export function problemCounts(problems: Problem[]): {
  errors: number;
  warnings: number;
} {
  let errors = 0;
  let warnings = 0;
  for (const p of problems) {
    if (p.severity === "error") errors += 1;
    else warnings += 1;
  }
  return { errors, warnings };
}

// ---------------------------------------------------------------------------
// Log panel
// ---------------------------------------------------------------------------

export interface LogEntry {
  kind: "cmd" | "out" | "err" | "note";
  text: string;
}

export const MAX_LOG_ENTRIES = 200;

/** Append, keeping the newest MAX_LOG_ENTRIES (oldest drop first). */
export function appendLog(entries: LogEntry[], entry: LogEntry): LogEntry[] {
  const next = [...entries, entry];
  return next.length > MAX_LOG_ENTRIES ? next.slice(next.length - MAX_LOG_ENTRIES) : next;
}

/** One-line status for the toolbar after a Build/Run/Publish step. */
export function stepStatus(
  step: "build" | "install" | "run" | "publish",
  code: number,
): string {
  const label =
    step === "build"
      ? "Build"
      : step === "install"
        ? "Install"
        : step === "run"
          ? "Run"
          : "Publish";
  return code === 0 ? label + " succeeded" : label + " failed (exit " + code + ")";
}

// --- 0.2.0 additions -------------------------------------------------------
export function launchCommand(project: Project): string {
  return "sevyn app launch " + project.id;
}
export function closeCommand(project: Project): string {
  return "sevyn app close " + project.id;
}
export function verifyCommand(project: Project): string {
  return "sevyn app verify " + project.bundlePath;
}
export function logsCommand(project: Project): string {
  return "sevyn app logs " + project.id;
}
export function logFileCommand(project: Project): string {
  return "sevyn files cat /data/logs/" + project.id + ".log";
}
export function statCommand(path: string): string {
  return "sevyn files stat " + path;
}
export function catCommand(path: string): string {
  return "sevyn files cat " + path;
}
export function workbenchUrl(project: Project): string {
  return CODE_SERVER_URL + "/?folder=" + encodeURIComponent(project.dir);
}
export function openWorkbenchCommand(project: Project): string {
  return 'sevyn web open-tab "' + workbenchUrl(project) + '"';
}
/** Close a webd tab by id — the single-reused-tab discipline. */
export function closeWorkbenchCommand(tabId: string): string {
  return 'sevyn web close-tab "' + tabId.replace(/"/g, "") + '"';
}
/** Parse tab id from `sevyn web open-tab` JSON ({tab:{id}} or {id}). */
export function parseTabId(out: string): string | null {
  try {
    const d = JSON.parse(out) as { tab?: { id?: string }; id?: string };
    return d.tab?.id ?? d.id ?? null;
  } catch {
    return null;
  }
}
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** UTF-8 -> base64 without btoa (Hermes-safe). */
export function utf8ToBase64(text: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let cp = text.codePointAt(i) ?? 0;
    if (cp > 0xffff) i++;
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000)
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 63),
        0x80 | ((cp >> 6) & 63),
        0x80 | (cp & 63),
      );
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i],
      b = bytes[i + 1],
      c = bytes[i + 2];
    out += B64[a >> 2] + B64[((a & 3) << 4) | ((b ?? 0) >> 4)];
    out += b === undefined ? "=" : B64[((b & 15) << 2) | ((c ?? 0) >> 6)];
    out += c === undefined ? "=" : B64[c & 63];
  }
  return out;
}
/** Chunked write commands for one file (write-base64 then appends). */
export function writeFileCommands(path: string, content: string): string[] {
  const b64 = utf8ToBase64(content);
  const CHUNK = 6000; // keep each cli.exec line modest
  if (b64.length === 0) return ["sevyn files write-base64 " + path + " "];
  const cmds: string[] = [];
  for (let i = 0; i < b64.length; i += CHUNK) {
    const verb = i === 0 ? "write-base64" : "append-base64";
    cmds.push("sevyn files " + verb + " " + path + " " + b64.slice(i, i + CHUNK));
  }
  return cmds;
}
/** Parse `sevyn files list` output into entry names. */
export function parseFileList(out: string): string[] {
  return out
    .split("\n")
    .map((l) => l.trim().split(/\s+/).pop() ?? "")
    .filter((n) => n !== "" && n !== "." && n !== "..");
}

// ---------------------------------------------------------------------------
// Game tools (engine slice 4): game template, asset browser,
// model viewer, scene inspector, play-in-editor. Pure logic —
// Code.tsx renders and wires cli.exec + Sevyn.gameRender.
// ---------------------------------------------------------------------------

export const GAME_ASSET_DIRS = [
  "assets/models",
  "assets/textures",
  "assets/sounds",
  "assets/scenes",
] as const;

export function gameAssetsDir(project: Project): string {
  return project.dir + "/assets";
}

/** Asset kinds the cook step understands (engine cook.rs). */
export function assetKind(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".glb") || lower.endsWith(".gltf")) return "model";
  if (lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg"))
    return "texture";
  if (lower.endsWith(".wav") || lower.endsWith(".ogg") || lower.endsWith(".mp3"))
    return "sound";
  if (lower.endsWith(".scene.json")) return "scene";
  return "data";
}

export function isModelPath(path: string): boolean {
  return assetKind(path) === "model";
}

/** Validate an asset path typed/picked in the browser: must
 * live under the project (daemon allowlist root) with a known
 * extension, no traversal. Returns error or null. */
export function validateAssetPath(project: Project, path: string): string | null {
  if (path === "") return "Pick an asset first.";
  if (path.includes("..")) return "Asset path cannot contain ..";
  if (!path.startsWith(project.dir + "/"))
    return "Asset must live inside the project (" + project.dir + ").";
  if (!/^[A-Za-z0-9_.\-/]+$/.test(path))
    return "Asset path has characters the CLI cannot carry.";
  return null;
}

/** sevyn game cook for the project's assets (validates glTF
 * for real, packs + writes the hashed manifest into the
 * project so Build bundles it). */
export function cookCommand(project: Project, assetPaths: string[]): string {
  return "sevyn game cook " + assetPaths.join(" ") + " --out " + project.dir;
}

/** Import = copy a picked file into assets/<kind-dir>/ via the
 * files verbs (honest: the source must already be on device). */
export function importAssetCommand(
  project: Project,
  sourcePath: string,
): { command: string; dest: string } | { error: string } {
  if (sourcePath.includes("..") || !sourcePath.startsWith("/"))
    return { error: "Import source must be an absolute on-device path." };
  if (!/^[A-Za-z0-9_.\-/]+$/.test(sourcePath))
    return { error: "Import source has characters the CLI cannot carry." };
  const name = sourcePath.split("/").pop() ?? "";
  if (name === "") return { error: "Import source has no file name." };
  const kind = assetKind(name);
  const dir =
    kind === "model"
      ? "assets/models"
      : kind === "texture"
        ? "assets/textures"
        : kind === "sound"
          ? "assets/sounds"
          : kind === "scene"
            ? "assets/scenes"
            : "assets/data";
  const dest = project.dir + "/" + dir + "/" + name;
  return { command: "sevyn files copy " + sourcePath + " " + dest, dest };
}

// --- Scene inspector (scene JSON contract, engine cook.rs) ---

export interface SceneEntity {
  name: string;
  model?: string;
  position: [number, number, number];
  rotationY?: number;
  scale?: number;
  color?: string;
  /** Hierarchy: parent entity name (absent = scene root). */
  parent?: string;
  /** Component: animation clip played in editor/game. */
  animation?: { clip: string; time?: number; loop?: boolean };
  /** Component: material overrides (PBR). */
  material?: {
    tint?: [number, number, number, number];
    metallic?: number;
    roughness?: number;
    emissive?: [number, number, number];
  };
  /** Component: punctual light at this entity. */
  light?: {
    kind: "point" | "spot";
    color?: [number, number, number];
    intensity?: number;
    range?: number;
  };
  castShadow?: boolean;
}

export interface SceneFile {
  name: string;
  entities: SceneEntity[];
}

export function parseSceneJson(text: string): { scene: SceneFile } | { error: string } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return {
      error: "scene is not valid JSON: " + (e instanceof Error ? e.message : String(e)),
    };
  }
  if (typeof data !== "object" || data === null)
    return { error: "scene must be a JSON object" };
  const root = data as Record<string, unknown>;
  if (!Array.isArray(root.entities)) return { error: "scene missing entities array" };
  const entities: SceneEntity[] = [];
  for (let i = 0; i < root.entities.length; i++) {
    const raw = root.entities[i] as Record<string, unknown>;
    if (typeof raw !== "object" || raw === null)
      return { error: "entity " + i + " must be an object" };
    if (typeof raw.name !== "string" || raw.name === "")
      return { error: "entity " + i + " missing name" };
    const pos = raw.position ?? [0, 0, 0];
    if (
      !Array.isArray(pos) ||
      pos.length !== 3 ||
      pos.some((v) => typeof v !== "number" || !isFinite(v))
    )
      return { error: "entity " + i + " position must be [x,y,z] numbers" };
    if (raw.scale !== undefined && (typeof raw.scale !== "number" || raw.scale <= 0))
      return { error: "entity " + i + " scale must be a positive number" };
    entities.push({
      name: raw.name,
      model: typeof raw.model === "string" ? raw.model : undefined,
      position: [pos[0] as number, pos[1] as number, pos[2] as number],
      rotationY: typeof raw.rotationY === "number" ? raw.rotationY : undefined,
      scale: typeof raw.scale === "number" ? raw.scale : undefined,
      color: typeof raw.color === "string" ? raw.color : undefined,
      parent: typeof raw.parent === "string" ? raw.parent : undefined,
      animation:
        typeof raw.animation === "object" &&
        raw.animation !== null &&
        typeof (raw.animation as Record<string, unknown>).clip === "string"
          ? {
              clip: (raw.animation as Record<string, unknown>).clip as string,
              time:
                typeof (raw.animation as Record<string, unknown>).time === "number"
                  ? ((raw.animation as Record<string, unknown>).time as number)
                  : undefined,
              loop:
                typeof (raw.animation as Record<string, unknown>).loop === "boolean"
                  ? ((raw.animation as Record<string, unknown>).loop as boolean)
                  : undefined,
            }
          : undefined,
      castShadow: typeof raw.castShadow === "boolean" ? raw.castShadow : undefined,
    });
  }
  return {
    scene: {
      name: typeof root.name === "string" ? root.name : "scene",
      entities,
    },
  };
}

export function sceneToJson(scene: SceneFile): string {
  return JSON.stringify(scene, null, 2) + "\n";
}

/** Inspector edit: set one numeric field on an entity, clamped
 * to sane ranges; returns a new scene (immutable update). */
export function editSceneEntity(
  scene: SceneFile,
  index: number,
  field: "x" | "y" | "z" | "rotationY" | "scale",
  value: number,
): SceneFile {
  const entities = scene.entities.map((e, i) => {
    if (i !== index) return e;
    const next: SceneEntity = { ...e, position: [...e.position] };
    if (field === "x") next.position[0] = value;
    else if (field === "y") next.position[1] = value;
    else if (field === "z") next.position[2] = value;
    else if (field === "rotationY") next.rotationY = value;
    else next.scale = Math.max(0.01, Math.min(100, value));
    return next;
  });
  return { ...scene, entities };
}

// --- Model viewer frame (daemon mesh protocol) ---

export interface ViewerState {
  modelPath: string;
  yaw: number;
  pitch: number;
  distance: number;
  wireframe: boolean;
  /** Model bounds centre/radius from the daemon reply, once
   * known; defaults frame a unit model at the origin. */
  center: [number, number, number];
  radius: number;
}

export function newViewer(modelPath: string): ViewerState {
  return {
    modelPath,
    yaw: 0.6,
    pitch: 0.35,
    distance: 3.2,
    wireframe: false,
    center: [0, 0, 0],
    radius: 0.5,
  };
}

/** Frame JSON for Sevyn.gameRender: sky quad + one mesh
 * instance orbited by the viewer state. Distance is in
 * bounding-radius units so any model frames the same. */
export function viewerFrameJson(
  viewer: ViewerState,
  width: number,
  height: number,
): string {
  const dist = Math.max(0.1, viewer.distance * viewer.radius);
  const pitch = Math.max(-1.45, Math.min(1.45, viewer.pitch));
  const eye: [number, number, number] = [
    viewer.center[0] + dist * Math.cos(pitch) * Math.sin(viewer.yaw),
    viewer.center[1] + dist * Math.sin(pitch),
    viewer.center[2] + dist * Math.cos(pitch) * Math.cos(viewer.yaw),
  ];
  const r3 = (v: number): number => Math.round(v * 1000) / 1000;
  return JSON.stringify({
    w: Math.round(width),
    h: Math.round(height),
    quads: [[0, 0, Math.round(width), Math.round(height), "#87ceeb", 0, -100, 4, 0]],
    camera3d: { eye: eye.map(r3), target: viewer.center.map(r3), fov: 50 },
    meshes: [
      {
        model: viewer.modelPath,
        pos: [0, 0, 0],
        rotY: 0,
        rotX: 0,
        scale: 1,
        wireframe: viewer.wireframe,
      },
    ],
  });
}

/** Scene play-in-editor frame: sky + ground quads + every
 * entity model at its inspector transform. */
export function sceneFrameJson(
  project: Project,
  scene: SceneFile,
  width: number,
  height: number,
): string {
  const meshes = scene.entities
    .filter((e) => e.model)
    .map((e) => ({
      model: (e.model as string).startsWith("/")
        ? (e.model as string)
        : project.dir + "/" + e.model,
      pos: e.position,
      rotY: e.rotationY ?? 0,
      rotX: 0,
      scale: e.scale ?? 1,
      tint: e.material?.tint,
      anim: e.animation
        ? {
            clip: e.animation.clip,
            time: e.animation.time ?? 0,
            loop: e.animation.loop ?? true,
          }
        : undefined,
      castShadow: e.castShadow ?? true,
    }));
  const points = scene.entities
    .filter((e) => e.light?.kind === "point")
    .map((e) => ({
      pos: e.position,
      color: e.light?.color ?? [1, 0.9, 0.75],
      intensity: e.light?.intensity ?? 12,
      range: e.light?.range ?? 18,
    }));
  return JSON.stringify({
    w: Math.round(width),
    h: Math.round(height),
    quads: [
      [0, 0, Math.round(width), Math.round(height * 0.62), "#87ceeb", 0, -100, 4, 0],
      [
        0,
        Math.round(height * 0.62),
        Math.round(width),
        Math.round(height * 0.38),
        "#2f9e44",
        0,
        -90,
        2,
        0,
      ],
    ],
    camera3d: { eye: [0, 3.2, 9], target: [0, 0.8, -6], fov: 55 },
    meshes,
    lights: {
      sun: { dir: [0.45, 0.85, 0.55], intensity: 2.6, shadow: true },
      ambient: {
        sky: [0.55, 0.7, 0.95],
        ground: [0.35, 0.42, 0.3],
        intensity: 0.55,
      },
      points,
      shadowCenter: [0, 0, -8],
      shadowRadius: 26,
      exposure: 1,
    },
  });
}

/** Default scene shipped by the game template. */
export function defaultSceneJson(): string {
  return sceneToJson({
    name: "main",
    entities: [
      {
        name: "coin",
        model: "assets/models/coin.glb",
        position: [0, 0.9, -8],
        rotationY: 0.5,
        scale: 1,
      },
      {
        name: "coin-2",
        model: "assets/models/coin.glb",
        position: [2.2, 0.9, -14],
        rotationY: 1.2,
        scale: 1,
      },
    ],
  });
}

// --- Full editor (engine completion): hierarchy, gizmos,
// component inspector helpers, undo/redo, animation preview,
// one-click export. Pure functions; GamePanel drives them. ---

export interface HierarchyRow {
  index: number;
  depth: number;
  name: string;
}

/** Flatten the entity hierarchy depth-first (roots first,
 * children under parents). Orphans/cycles surface as roots so
 * nothing disappears from the tree. */
export function hierarchyRows(scene: SceneFile): HierarchyRow[] {
  const byName = new Map<string, number>();
  scene.entities.forEach((e, i) => byName.set(e.name, i));
  const children = new Map<number, number[]>();
  const roots: number[] = [];
  scene.entities.forEach((e, i) => {
    const parent = e.parent !== undefined ? byName.get(e.parent) : undefined;
    if (parent === undefined || parent === i) roots.push(i);
    else {
      const list = children.get(parent) ?? [];
      list.push(i);
      children.set(parent, list);
    }
  });
  const rows: HierarchyRow[] = [];
  const seen = new Set<number>();
  const walk = (index: number, depth: number): void => {
    if (seen.has(index)) return;
    seen.add(index);
    rows.push({ index, depth, name: scene.entities[index].name });
    for (const child of children.get(index) ?? []) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  scene.entities.forEach((_, i) => {
    if (!seen.has(i)) walk(i, 0);
  });
  return rows;
}

/** Reparent an entity (null = root). Refuses cycles. */
export function reparentEntity(
  scene: SceneFile,
  index: number,
  parentName: string | null,
): { scene: SceneFile } | { error: string } {
  const entity = scene.entities[index];
  if (!entity) return { error: "no such entity" };
  if (parentName !== null) {
    if (parentName === entity.name) return { error: "an entity cannot parent itself" };
    // Walk up from the new parent; meeting `entity` is a cycle.
    let cursor: string | undefined = parentName;
    const guard = new Set<string>();
    while (cursor !== undefined && !guard.has(cursor)) {
      if (cursor === entity.name) return { error: "that would create a hierarchy cycle" };
      guard.add(cursor);
      cursor = scene.entities.find((e) => e.name === cursor)?.parent;
    }
    if (!scene.entities.some((e) => e.name === parentName))
      return { error: "parent entity not found" };
  }
  const entities = scene.entities.map((e, i) =>
    i === index ? { ...e, parent: parentName ?? undefined } : e,
  );
  return { scene: { ...scene, entities } };
}

export function addEntity(
  scene: SceneFile,
  partial: Partial<SceneEntity> = {},
): SceneFile {
  let n = scene.entities.length + 1;
  let name = partial.name ?? "entity-" + n;
  while (scene.entities.some((e) => e.name === name)) {
    n++;
    name = "entity-" + n;
  }
  return {
    ...scene,
    entities: [
      ...scene.entities,
      {
        name,
        model: partial.model,
        position: partial.position ?? [0, 0, -8],
        rotationY: partial.rotationY ?? 0,
        scale: partial.scale ?? 1,
        parent: partial.parent,
      },
    ],
  };
}

/** Remove an entity; its children move to its parent. */
export function removeEntity(scene: SceneFile, index: number): SceneFile {
  const removed = scene.entities[index];
  if (!removed) return scene;
  return {
    ...scene,
    entities: scene.entities
      .filter((_, i) => i !== index)
      .map((e) => (e.parent === removed.name ? { ...e, parent: removed.parent } : e)),
  };
}

export function duplicateEntity(scene: SceneFile, index: number): SceneFile {
  const source = scene.entities[index];
  if (!source) return scene;
  let name = source.name + "-copy";
  let n = 2;
  while (scene.entities.some((e) => e.name === name)) {
    name = source.name + "-copy-" + n;
    n++;
  }
  const copy: SceneEntity = {
    ...source,
    name,
    position: [source.position[0] + 0.5, source.position[1], source.position[2]],
  };
  const entities = scene.entities.slice();
  entities.splice(index + 1, 0, copy);
  return { ...scene, entities };
}

export type GizmoMode = "move" | "rotate" | "scale";
export type GizmoAxis = "x" | "y" | "z";

/** Transform gizmo step: move along an axis, rotate around Y
 * (the scene's rotation axis), or uniform-scale. Snapping is
 * the caller's delta choice (0.5 move / 0.2 rotate / 0.1 scale
 * defaults in the panel). */
export function gizmoApply(
  scene: SceneFile,
  index: number,
  mode: GizmoMode,
  axis: GizmoAxis,
  delta: number,
): SceneFile {
  const entity = scene.entities[index];
  if (!entity) return scene;
  if (mode === "move")
    return editSceneEntity(
      scene,
      index,
      axis,
      entity.position[axis === "x" ? 0 : axis === "y" ? 1 : 2] + delta,
    );
  if (mode === "rotate")
    return editSceneEntity(scene, index, "rotationY", (entity.rotationY ?? 0) + delta);
  return editSceneEntity(scene, index, "scale", (entity.scale ?? 1) + delta);
}

// Undo/redo history over scene snapshots.
export interface EditorHistory {
  past: SceneFile[];
  present: SceneFile;
  future: SceneFile[];
}
export function newHistory(scene: SceneFile): EditorHistory {
  return { past: [], present: scene, future: [] };
}
export function historyPush(history: EditorHistory, scene: SceneFile): EditorHistory {
  return {
    past: [...history.past.slice(-99), history.present],
    present: scene,
    future: [],
  };
}
export function historyUndo(history: EditorHistory): EditorHistory {
  const previous = history.past[history.past.length - 1];
  if (!previous) return history;
  return {
    past: history.past.slice(0, -1),
    present: previous,
    future: [history.present, ...history.future],
  };
}
export function historyRedo(history: EditorHistory): EditorHistory {
  const next = history.future[0];
  if (!next) return history;
  return {
    past: [...history.past, history.present],
    present: next,
    future: history.future.slice(1),
  };
}

/** Animation preview frame: viewer orbit + clip at time t. */
export function animationPreviewFrameJson(
  viewer: ViewerState,
  clip: string,
  time: number,
  width: number,
  height: number,
): string {
  const frame = JSON.parse(viewerFrameJson(viewer, width, height)) as {
    meshes: Record<string, unknown>[];
    lights?: unknown;
  };
  if (frame.meshes[0]) {
    frame.meshes[0].anim = { clip, time, loop: true };
    frame.meshes[0].castShadow = true;
  }
  frame.lights = {
    sun: { dir: [0.45, 0.85, 0.55], intensity: 2.6, shadow: true },
    ambient: { sky: [0.55, 0.7, 0.95], ground: [0.35, 0.42, 0.3], intensity: 0.55 },
    shadowCenter: [0, 0, 0],
    shadowRadius: 6,
    exposure: 1,
  };
  return JSON.stringify(frame);
}

/** One-click .sevyn export: cook assets, build bundle, verify.
 * Returns the exact command sequence; the panel runs them in
 * order and stops on the first failure (honest, no fake done). */
export function exportCommands(project: Project, assetPaths: string[]): string[] {
  const commands: string[] = [];
  if (assetPaths.length > 0) commands.push(cookCommand(project, assetPaths));
  commands.push(buildCommand(project), verifyCommand(project));
  return commands;
}
