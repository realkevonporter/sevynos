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
  /** Component: rigid body (engine physics pass). */
  rigidBody?: RigidBodyComponent;
  /** Component: collision shape (engine physics pass). */
  collider?: ColliderComponent;
  /** Component: joint to another entity by name. */
  joint?: JointComponent;
  /** Component: distance LOD (streaming pass). */
  lod?: LodComponent;
  /** Streaming cell id override; absent = derived from position
   * and the scene's streaming.cellSize. */
  cell?: string;
  /** Component: gameplay script (0.7.0, see ScriptComponent). */
  script?: ScriptComponent;
}

export type RigidBodyKind = "static" | "dynamic" | "kinematic";

export interface RigidBodyComponent {
  kind: RigidBodyKind;
  mass?: number;
  gravityScale?: number;
  linearDamping?: number;
  angularDamping?: number;
  /** Start asleep; wakes on contact/impulse. */
  sleeping?: boolean;
}

export type ColliderShape = "box" | "sphere" | "capsule";

export interface ColliderComponent {
  shape: ColliderShape;
  /** Box: half extents [x,y,z]. Sphere: [radius,0,0].
   * Capsule: [radius, halfHeight, 0] (Y axis). World units,
   * multiplied by entity scale in the editor overlay. */
  size?: [number, number, number];
  /** Offset from the entity position (world units). */
  offset?: [number, number, number];
  friction?: number;
  restitution?: number;
  /** Sensor only: overlap events, no solver response. */
  trigger?: boolean;
}

export type JointKind = "distance" | "ball" | "hinge";

export interface JointComponent {
  kind: JointKind;
  /** Other entity's name. */
  target: string;
  /** Anchor offset from this entity's position. */
  anchor?: [number, number, number];
  /** Hinge/distance limits (radians / world units). */
  limitMin?: number;
  limitMax?: number;
  /** Hinge motor target speed (rad/s); absent = no motor. */
  motorSpeed?: number;
}

export interface LodComponent {
  /** Full-detail model shown within `near` world units. */
  near?: number;
  /** Beyond `far` the entity is culled (or swaps to `model`). */
  far?: number;
  /** Optional low-detail model path swapped in past `near`. */
  model?: string;
}

export interface SceneFile {
  name: string;
  entities: SceneEntity[];
  /** Streaming world settings (cell grid over XZ). */
  streaming?: { cellSize: number; budgetCells?: number };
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
    const num = (v: unknown): number | undefined =>
      typeof v === "number" && isFinite(v) ? v : undefined;
    const vec3 = (v: unknown): [number, number, number] | undefined =>
      Array.isArray(v) &&
      v.length === 3 &&
      v.every((n) => typeof n === "number" && isFinite(n))
        ? [v[0] as number, v[1] as number, v[2] as number]
        : undefined;
    const obj = (v: unknown): Record<string, unknown> | null =>
      typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
    const rb = obj(raw.rigidBody);
    if (rb !== null && !["static", "dynamic", "kinematic"].includes(String(rb.kind)))
      return { error: "entity " + i + " rigidBody.kind must be static|dynamic|kinematic" };
    if (
      rb !== null &&
      rb.mass !== undefined &&
      (num(rb.mass) === undefined || (rb.mass as number) < 0)
    )
      return { error: "entity " + i + " rigidBody.mass must be a non-negative number" };
    const col = obj(raw.collider);
    if (col !== null && !["box", "sphere", "capsule"].includes(String(col.shape)))
      return { error: "entity " + i + " collider.shape must be box|sphere|capsule" };
    if (col !== null && col.size !== undefined && vec3(col.size) === undefined)
      return { error: "entity " + i + " collider.size must be [x,y,z] numbers" };
    const joint = obj(raw.joint);
    if (joint !== null && !["distance", "ball", "hinge"].includes(String(joint.kind)))
      return { error: "entity " + i + " joint.kind must be distance|ball|hinge" };
    if (joint !== null && (typeof joint.target !== "string" || joint.target === ""))
      return { error: "entity " + i + " joint.target must name another entity" };
    const lod = obj(raw.lod);
    const mat = obj(raw.material);
    const light = obj(raw.light);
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
      // material/light were dropped on load before the physics
      // pass (load→save lost them); keep them round-tripping.
      material:
        mat === null
          ? undefined
          : {
              tint:
                Array.isArray(mat.tint) && mat.tint.length === 4
                  ? (mat.tint as [number, number, number, number])
                  : undefined,
              metallic: num(mat.metallic),
              roughness: num(mat.roughness),
              emissive: vec3(mat.emissive),
            },
      light:
        light === null || (light.kind !== "point" && light.kind !== "spot")
          ? undefined
          : {
              kind: light.kind,
              color: vec3(light.color),
              intensity: num(light.intensity),
              range: num(light.range),
            },
      castShadow: typeof raw.castShadow === "boolean" ? raw.castShadow : undefined,
      rigidBody:
        rb === null
          ? undefined
          : {
              kind: rb.kind as RigidBodyKind,
              mass: num(rb.mass),
              gravityScale: num(rb.gravityScale),
              linearDamping: num(rb.linearDamping),
              angularDamping: num(rb.angularDamping),
              sleeping: typeof rb.sleeping === "boolean" ? rb.sleeping : undefined,
            },
      collider:
        col === null
          ? undefined
          : {
              shape: col.shape as ColliderShape,
              size: vec3(col.size),
              offset: vec3(col.offset),
              friction: num(col.friction),
              restitution: num(col.restitution),
              trigger: typeof col.trigger === "boolean" ? col.trigger : undefined,
            },
      joint:
        joint === null
          ? undefined
          : {
              kind: joint.kind as JointKind,
              target: joint.target as string,
              anchor: vec3(joint.anchor),
              limitMin: num(joint.limitMin),
              limitMax: num(joint.limitMax),
              motorSpeed: num(joint.motorSpeed),
            },
      lod:
        lod === null
          ? undefined
          : {
              near: num(lod.near),
              far: num(lod.far),
              model: typeof lod.model === "string" ? lod.model : undefined,
            },
      script: ((): ScriptComponent | undefined => {
        const sc = obj(raw.script);
        if (sc === null || typeof sc.path !== "string" || sc.path === "")
          return undefined;
        return {
          path: sc.path,
          hooks: Array.isArray(sc.hooks)
            ? sc.hooks.filter((h): h is string => typeof h === "string")
            : [],
        };
      })(),
      cell: typeof raw.cell === "string" ? raw.cell : undefined,
    });
  }
  const streaming = ((): SceneFile["streaming"] => {
    const s =
      typeof root.streaming === "object" && root.streaming !== null
        ? (root.streaming as Record<string, unknown>)
        : null;
    if (s === null || typeof s.cellSize !== "number" || !(s.cellSize > 0))
      return undefined;
    return {
      cellSize: s.cellSize,
      budgetCells:
        typeof s.budgetCells === "number" && s.budgetCells > 0
          ? Math.round(s.budgetCells)
          : undefined,
    };
  })();
  return {
    scene: {
      name: typeof root.name === "string" ? root.name : "scene",
      entities,
      streaming,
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
    modelStats: true,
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

/** Play-in-editor camera (shared by the frame and the JS-side
 * debug overlay projection so they line up). */
export const PLAY_CAMERA = {
  eye: [0, 3.2, 9] as [number, number, number],
  target: [0, 0.8, -6] as [number, number, number],
  fov: 55,
};

export interface DebugToggles {
  colliders: boolean;
  joints: boolean;
  cells: boolean;
}

export const NO_DEBUG: DebugToggles = {
  colliders: false,
  joints: false,
  cells: false,
};

/** Scene play-in-editor frame: sky + ground quads + every
 * entity model at its inspector transform. Physics/LOD
 * components ride each mesh entry for the daemon's physics +
 * streaming pass (older daemons ignore unknown fields — the
 * frame parser is lookup-based); debug toggles add projected
 * overlay quads (see debugOverlayQuads). */
export function sceneFrameJson(
  project: Project,
  scene: SceneFile,
  width: number,
  height: number,
  debug: DebugToggles = NO_DEBUG,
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
      name: e.name,
      rigidBody: e.rigidBody,
      collider: e.collider,
      joint: e.joint,
      lod: e.lod,
      cell: e.cell ?? cellIdFor(scene, e),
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
    modelStats: true,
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
      ...debugOverlayQuads(scene, debug, width, height),
    ],
    camera3d: PLAY_CAMERA,
    meshes,
    streaming: scene.streaming,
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

/** Default scene shipped by the game template. Coins carry
 * rigidBody+collider+lod and the scene a streaming grid so the
 * inspector, profiler and visual-debug toggles have real data
 * on first open. */
export function defaultSceneJson(): string {
  return sceneToJson({
    name: "main",
    streaming: { cellSize: 16, budgetCells: 25 },
    entities: [
      {
        name: "coin",
        model: "assets/models/coin.glb",
        position: [0, 0.9, -8],
        rotationY: 0.5,
        scale: 1,
        rigidBody: { kind: "dynamic", mass: 1 },
        collider: { shape: "sphere", size: [0.5, 0, 0], friction: 0.4, restitution: 0.3 },
        lod: { near: 30, far: 90 },
      },
      {
        name: "coin-2",
        model: "assets/models/coin.glb",
        position: [2.2, 0.9, -14],
        rotationY: 1.2,
        scale: 1,
        rigidBody: { kind: "dynamic", mass: 1 },
        collider: { shape: "sphere", size: [0.5, 0, 0], friction: 0.4, restitution: 0.3 },
        lod: { near: 30, far: 90 },
      },
      {
        name: "ground",
        position: [0, -0.5, -10],
        rigidBody: { kind: "static" },
        collider: { shape: "box", size: [20, 0.5, 20], friction: 0.8 },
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

// --- Editor upgrades (physics/streaming pass): component
// inspector, hot reload, profiler, visual debugging, daemon
// log. Pure functions; GamePanel drives them. Honest labels:
// the daemon reply carries per-model stats today and may carry
// a `stats` object from the physics/streaming pass — anything
// not in the reply is measured JS-side or counted from the
// scene, and the panel says which. ---

export type ComponentName = "rigidBody" | "collider" | "joint" | "lod";

/** Default component the inspector's Add buttons create. Joint
 * defaults its target to the first other entity ("" when the
 * scene has one entity — the inspector then asks for a target
 * before saving; parseSceneJson refuses an empty target). */
export function defaultComponent(
  scene: SceneFile,
  index: number,
  component: ComponentName,
): RigidBodyComponent | ColliderComponent | JointComponent | LodComponent {
  if (component === "rigidBody") return { kind: "dynamic", mass: 1 };
  if (component === "collider")
    return { shape: "box", size: [0.5, 0.5, 0.5], friction: 0.5, restitution: 0 };
  if (component === "lod") return { near: 30, far: 90 };
  const other = scene.entities.find((_, i) => i !== index);
  return { kind: "ball", target: other?.name ?? "" };
}

/** Add/replace (value) or remove (null) one component. */
export function setComponent(
  scene: SceneFile,
  index: number,
  component: ComponentName,
  value:
    | RigidBodyComponent
    | ColliderComponent
    | JointComponent
    | LodComponent
    | null,
): SceneFile {
  if (!scene.entities[index]) return scene;
  const entities = scene.entities.map((e, i) => {
    if (i !== index) return e;
    const next: SceneEntity = { ...e };
    if (component === "rigidBody")
      next.rigidBody = (value as RigidBodyComponent | null) ?? undefined;
    else if (component === "collider")
      next.collider = (value as ColliderComponent | null) ?? undefined;
    else if (component === "joint")
      next.joint = (value as JointComponent | null) ?? undefined;
    else next.lod = (value as LodComponent | null) ?? undefined;
    return next;
  });
  return { ...scene, entities };
}

const COMPONENT_RANGES: Record<string, [number, number]> = {
  mass: [0, 100000],
  gravityScale: [-4, 4],
  linearDamping: [0, 10],
  angularDamping: [0, 10],
  friction: [0, 4],
  restitution: [0, 1],
  limitMin: [-100, 100],
  limitMax: [-100, 100],
  motorSpeed: [-100, 100],
  near: [0, 10000],
  far: [0, 10000],
};

/** Inspector field edit on a component: numeric fields clamp to
 * sane ranges, enum/boolean/string fields pass through only
 * when the type matches. No component -> scene unchanged. */
export function editComponentField(
  scene: SceneFile,
  index: number,
  component: ComponentName,
  field: string,
  value: number | string | boolean,
): SceneFile {
  const entity = scene.entities[index];
  const current = entity?.[component];
  if (!entity || current === undefined) return scene;
  const next: Record<string, unknown> = { ...current };
  if (typeof value === "number") {
    if (!isFinite(value)) return scene;
    const range = COMPONENT_RANGES[field];
    next[field] =
      range === undefined
        ? value
        : Math.max(range[0], Math.min(range[1], value));
  } else {
    next[field] = value;
  }
  return setComponent(
    scene,
    index,
    component,
    next as RigidBodyComponent & ColliderComponent & JointComponent & LodComponent,
  );
}

/** Collider size axis edit (size[axis], clamped positive). */
export function editColliderSize(
  scene: SceneFile,
  index: number,
  axis: 0 | 1 | 2,
  value: number,
): SceneFile {
  const entity = scene.entities[index];
  if (!entity?.collider || !isFinite(value)) return scene;
  const size: [number, number, number] = [
    ...(entity.collider.size ?? [0.5, 0.5, 0.5]),
  ];
  size[axis] = Math.max(0, Math.min(1000, value));
  return setComponent(scene, index, "collider", { ...entity.collider, size });
}

/** Streaming cell id for an entity: explicit override, else the
 * XZ grid cell at scene.streaming.cellSize, else null when the
 * scene has no streaming grid. */
export function cellIdFor(scene: SceneFile, entity: SceneEntity): string | null {
  if (entity.cell !== undefined) return entity.cell;
  const cellSize = scene.streaming?.cellSize;
  if (cellSize === undefined || !(cellSize > 0)) return null;
  const cx = Math.floor(entity.position[0] / cellSize);
  const cz = Math.floor(entity.position[2] / cellSize);
  return cx + "," + cz;
}

export interface SceneStats {
  entities: number;
  models: number;
  bodies: number;
  dynamicBodies: number;
  colliders: number;
  joints: number;
  lodEntities: number;
  /** Distinct streaming cells the scene's entities occupy. */
  cells: number;
}

/** Counts from the scene itself — the profiler's honest
 * fallback when the daemon reply has no stats object. */
export function sceneStats(scene: SceneFile): SceneStats {
  const cells = new Set<string>();
  let models = 0,
    bodies = 0,
    dynamicBodies = 0,
    colliders = 0,
    joints = 0,
    lodEntities = 0;
  for (const e of scene.entities) {
    if (e.model) models++;
    if (e.rigidBody) {
      bodies++;
      if (e.rigidBody.kind === "dynamic") dynamicBodies++;
    }
    if (e.collider) colliders++;
    if (e.joint) joints++;
    if (e.lod) lodEntities++;
    const cell = cellIdFor(scene, e);
    if (cell !== null) cells.add(cell);
  }
  return {
    entities: scene.entities.length,
    models,
    bodies,
    dynamicBodies,
    colliders,
    joints,
    lodEntities,
    cells: cells.size,
  };
}

// --- Visual debugging overlay ---
// The daemon frame has no line primitive, so debug geometry is
// projected JS-side with the play camera and drawn as dotted
// screen-space quads in the same frame. Quads render under the
// mesh pass, so overlay parts behind a model are occluded by
// it (depth-honest, labeled in the panel).

type Vec3 = [number, number, number];

const sub3 = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot3 = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const norm3 = (a: Vec3): Vec3 => {
  const len = Math.sqrt(dot3(a, a)) || 1;
  return [a[0] / len, a[1] / len, a[2] / len];
};

/** Project a world point with the play camera. Returns screen
 * [x, y] or null when behind the camera. fov is vertical. */
export function projectPoint(
  point: Vec3,
  width: number,
  height: number,
  camera: { eye: Vec3; target: Vec3; fov: number } = PLAY_CAMERA,
): [number, number] | null {
  const forward = norm3(sub3(camera.target, camera.eye));
  const right = norm3(cross3(forward, [0, 1, 0]));
  const up = cross3(right, forward);
  const rel = sub3(point, camera.eye);
  const depth = dot3(rel, forward);
  if (depth <= 0.05) return null;
  const tanHalf = Math.tan(((camera.fov / 2) * Math.PI) / 180);
  const aspect = width / Math.max(1, height);
  const ndcX = dot3(rel, right) / (depth * tanHalf * aspect);
  const ndcY = dot3(rel, up) / (depth * tanHalf);
  return [((ndcX + 1) / 2) * width, ((1 - ndcY) / 2) * height];
}

export type OverlayQuad = [
  number,
  number,
  number,
  number,
  string,
  number,
  number,
  number,
  number,
];

const MAX_DEBUG_QUADS = 3000; // daemon MAX_QUADS is 4096

function segmentQuads(
  a: Vec3,
  b: Vec3,
  color: string,
  width: number,
  height: number,
  out: OverlayQuad[],
): void {
  const pa = projectPoint(a, width, height);
  const pb = projectPoint(b, width, height);
  if (pa === null || pb === null) return;
  const dist = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]);
  const steps = Math.max(1, Math.min(120, Math.round(dist / 5)));
  for (let i = 0; i <= steps && out.length < MAX_DEBUG_QUADS; i++) {
    const t = i / steps;
    const x = pa[0] + (pb[0] - pa[0]) * t;
    const y = pa[1] + (pb[1] - pa[1]) * t;
    if (x < -4 || y < -4 || x > width + 4 || y > height + 4) continue;
    out.push([Math.round(x) - 1, Math.round(y) - 1, 3, 3, color, 0, 50, 4, 0]);
  }
}

function colliderSegments(entity: SceneEntity): [Vec3, Vec3][] {
  const col = entity.collider;
  if (!col) return [];
  const s = entity.scale ?? 1;
  const off = col.offset ?? [0, 0, 0];
  const center: Vec3 = [
    entity.position[0] + off[0],
    entity.position[1] + off[1],
    entity.position[2] + off[2],
  ];
  const size = col.size ?? [0.5, 0.5, 0.5];
  const segments: [Vec3, Vec3][] = [];
  if (col.shape === "box") {
    const hx = size[0] * s,
      hy = size[1] * s,
      hz = size[2] * s;
    const corners: Vec3[] = [];
    for (const sx of [-1, 1])
      for (const sy of [-1, 1])
        for (const sz of [-1, 1])
          corners.push([center[0] + sx * hx, center[1] + sy * hy, center[2] + sz * hz]);
    const edges: [number, number][] = [
      [0, 1], [0, 2], [0, 4], [1, 3], [1, 5], [2, 3],
      [2, 6], [3, 7], [4, 5], [4, 6], [5, 7], [6, 7],
    ];
    for (const [a, b] of edges) segments.push([corners[a], corners[b]]);
    return segments;
  }
  // Sphere: 3 great circles. Capsule: side lines + end circles
  // (radius size[0], half-height size[1] along Y).
  const radius = Math.max(0.01, size[0] * s);
  const halfHeight = col.shape === "capsule" ? Math.max(0, size[1] * s) : 0;
  const circle = (cy: number, plane: "xz" | "xy" | "zy"): void => {
    const n = 20;
    let prev: Vec3 | null = null;
    for (let i = 0; i <= n; i++) {
      const a = (i / n) * Math.PI * 2;
      const p: Vec3 =
        plane === "xz"
          ? [center[0] + Math.cos(a) * radius, cy, center[2] + Math.sin(a) * radius]
          : plane === "xy"
            ? [center[0] + Math.cos(a) * radius, cy + Math.sin(a) * radius, center[2]]
            : [center[0], cy + Math.sin(a) * radius, center[2] + Math.cos(a) * radius];
      if (prev !== null) segments.push([prev, p]);
      prev = p;
    }
  };
  if (col.shape === "sphere") {
    circle(center[1], "xz");
    circle(center[1], "xy");
    circle(center[1], "zy");
  } else {
    circle(center[1] + halfHeight, "xz");
    circle(center[1] - halfHeight, "xz");
    circle(center[1] + halfHeight, "xy");
    circle(center[1] - halfHeight, "xy");
    for (const sx of [-1, 1]) {
      segments.push([
        [center[0] + sx * radius, center[1] - halfHeight, center[2]],
        [center[0] + sx * radius, center[1] + halfHeight, center[2]],
      ]);
      segments.push([
        [center[0], center[1] - halfHeight, center[2] + sx * radius],
        [center[0], center[1] + halfHeight, center[2] + sx * radius],
      ]);
    }
  }
  return segments;
}

/** Debug overlay quads for the play frame: collider wireframes
 * (green; trigger = yellow), joint anchors + link lines
 * (magenta), streaming cell bounds on the ground plane (cyan).
 * Empty when every toggle is off. */
export function debugOverlayQuads(
  scene: SceneFile,
  debug: DebugToggles,
  width: number,
  height: number,
): OverlayQuad[] {
  if (!debug.colliders && !debug.joints && !debug.cells) return [];
  const out: OverlayQuad[] = [];
  if (debug.colliders) {
    for (const e of scene.entities) {
      const color = e.collider?.trigger ? "#ffd43b" : "#51cf66";
      for (const [a, b] of colliderSegments(e))
        segmentQuads(a, b, color, width, height, out);
    }
  }
  if (debug.joints) {
    const byName = new Map(scene.entities.map((e) => [e.name, e]));
    for (const e of scene.entities) {
      if (!e.joint) continue;
      const anchor: Vec3 = [
        e.position[0] + (e.joint.anchor?.[0] ?? 0),
        e.position[1] + (e.joint.anchor?.[1] ?? 0),
        e.position[2] + (e.joint.anchor?.[2] ?? 0),
      ];
      const r = 0.18;
      const cross: [Vec3, Vec3][] = [
        [
          [anchor[0] - r, anchor[1], anchor[2]],
          [anchor[0] + r, anchor[1], anchor[2]],
        ],
        [
          [anchor[0], anchor[1] - r, anchor[2]],
          [anchor[0], anchor[1] + r, anchor[2]],
        ],
        [
          [anchor[0], anchor[1], anchor[2] - r],
          [anchor[0], anchor[1], anchor[2] + r],
        ],
      ];
      for (const [a, b] of cross)
        segmentQuads(a, b, "#f06595", width, height, out);
      const target = byName.get(e.joint.target);
      if (target) segmentQuads(anchor, target.position, "#f06595", width, height, out);
    }
  }
  if (debug.cells && scene.streaming) {
    const cellSize = scene.streaming.cellSize;
    const seen = new Set<string>();
    for (const e of scene.entities) {
      const cell = cellIdFor(scene, e);
      if (cell === null || seen.has(cell)) continue;
      seen.add(cell);
      const [cx, cz] = cell.split(",").map((v) => parseInt(v, 10));
      if (!isFinite(cx) || !isFinite(cz)) continue; // explicit ids need not be grid coords
      const x0 = cx * cellSize,
        z0 = cz * cellSize,
        x1 = x0 + cellSize,
        z1 = z0 + cellSize;
      const corners: Vec3[] = [
        [x0, 0.02, z0],
        [x1, 0.02, z0],
        [x1, 0.02, z1],
        [x0, 0.02, z1],
      ];
      for (let i = 0; i < 4; i++)
        segmentQuads(corners[i], corners[(i + 1) % 4], "#22b8cf", width, height, out);
    }
  }
  return out;
}

/** Raycast probe against scene colliders (JS-side, editor
 * only): nearest hit along origin+dir. Box = AABB slab test,
 * sphere/capsule = bounding sphere. Labeled approximate in
 * the panel — the daemon owns real physics queries. */
export function raycastColliders(
  scene: SceneFile,
  origin: Vec3,
  dir: Vec3,
): { entity: string; distance: number; point: Vec3 } | null {
  const d = norm3(dir);
  let best: { entity: string; distance: number; point: Vec3 } | null = null;
  for (const e of scene.entities) {
    const col = e.collider;
    if (!col) continue;
    const s = e.scale ?? 1;
    const off = col.offset ?? [0, 0, 0];
    const center: Vec3 = [
      e.position[0] + off[0],
      e.position[1] + off[1],
      e.position[2] + off[2],
    ];
    const size = col.size ?? [0.5, 0.5, 0.5];
    let t: number | null = null;
    if (col.shape === "box") {
      let tMin = 0,
        tMax = Infinity;
      for (let axis = 0; axis < 3; axis++) {
        const half = size[axis] * s;
        const lo = center[axis] - half,
          hi = center[axis] + half;
        if (Math.abs(d[axis]) < 1e-9) {
          if (origin[axis] < lo || origin[axis] > hi) {
            tMin = Infinity;
            break;
          }
        } else {
          let t1 = (lo - origin[axis]) / d[axis];
          let t2 = (hi - origin[axis]) / d[axis];
          if (t1 > t2) [t1, t2] = [t2, t1];
          tMin = Math.max(tMin, t1);
          tMax = Math.min(tMax, t2);
          if (tMin > tMax) break;
        }
      }
      if (tMin !== Infinity && tMin <= tMax) t = tMin;
    } else {
      const radius =
        col.shape === "capsule"
          ? Math.max(size[0], size[1] + size[0]) * s
          : Math.max(0.01, size[0] * s);
      const rel = sub3(origin, center);
      const b = dot3(rel, d);
      const c = dot3(rel, rel) - radius * radius;
      const disc = b * b - c;
      if (disc >= 0) {
        const hit = -b - Math.sqrt(disc);
        if (hit >= 0) t = hit;
      }
    }
    if (t !== null && (best === null || t < best.distance)) {
      best = {
        entity: e.name,
        distance: Math.round(t * 100) / 100,
        point: [
          origin[0] + d[0] * t,
          origin[1] + d[1] * t,
          origin[2] + d[2] * t,
        ],
      };
    }
  }
  return best;
}

// --- Profiler ---

export interface DaemonStats {
  frameMs?: number;
  drawCalls?: number;
  residentCells?: number;
  residentModels?: number;
  physicsBodies?: number;
  physicsStepMs?: number;
}

/** Read the optional `stats` object from a gameRender reply
 * (physics/streaming daemon pass). Null when absent — the
 * profiler then shows JS-measured + scene-counted numbers,
 * labeled as such, never dressed as daemon numbers. */
export function parseDaemonStats(reply: unknown): DaemonStats | null {
  if (typeof reply !== "object" || reply === null) return null;
  const stats = (reply as Record<string, unknown>).stats;
  if (typeof stats !== "object" || stats === null) return null;
  const raw = stats as Record<string, unknown>;
  const pick = (key: string): number | undefined =>
    typeof raw[key] === "number" && isFinite(raw[key] as number)
      ? (raw[key] as number)
      : undefined;
  const out: DaemonStats = {
    frameMs: pick("frameMs"),
    drawCalls: pick("drawCalls"),
    residentCells: pick("residentCells"),
    residentModels: pick("residentModels"),
    physicsBodies: pick("physicsBodies"),
    physicsStepMs: pick("physicsStepMs"),
  };
  return Object.values(out).some((v) => v !== undefined) ? out : null;
}

/** Rolling JS frame-time samples (gameRender call duration). */
export function pushFrameSample(samples: number[], ms: number, cap = 60): number[] {
  const next = [...samples, ms];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

export function frameSampleSummary(samples: number[]): {
  avgMs: number;
  maxMs: number;
  fps: number;
} | null {
  if (samples.length === 0) return null;
  const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
  return {
    avgMs: Math.round(avg * 10) / 10,
    maxMs: Math.round(Math.max(...samples) * 10) / 10,
    fps: avg > 0 ? Math.round(1000 / avg) : 0,
  };
}

/** Profiler lines with provenance on every number. */
export function profilerLines(input: {
  daemon: DaemonStats | null;
  jsSamples: number[];
  scene: SceneStats | null;
  modelTris: number | null;
}): string[] {
  const lines: string[] = [];
  const js = frameSampleSummary(input.jsSamples);
  if (input.daemon?.frameMs !== undefined)
    lines.push("Frame " + input.daemon.frameMs.toFixed(2) + " ms (daemon)");
  else if (js !== null)
    lines.push(
      "Frame " + js.avgMs + " ms avg / " + js.maxMs + " max · ~" + js.fps +
        " fps (JS-measured gameRender call; daemon stats not in reply)",
    );
  else lines.push("Frame — (play the scene to measure)");
  if (input.daemon?.drawCalls !== undefined)
    lines.push("Draw calls " + input.daemon.drawCalls + " (daemon)");
  else if (input.scene !== null)
    lines.push(
      "Draw calls ~" + input.scene.models +
        " mesh instances (scene count; daemon draw calls not in reply)",
    );
  if (input.modelTris !== null)
    lines.push("Triangles " + input.modelTris + " (daemon model stats, selected/first model)");
  if (input.daemon?.residentCells !== undefined)
    lines.push("Resident cells " + input.daemon.residentCells + " (daemon)");
  else if (input.scene !== null)
    lines.push("Streaming cells " + input.scene.cells + " occupied (scene count)");
  if (input.daemon?.residentModels !== undefined)
    lines.push("Resident models " + input.daemon.residentModels + " (daemon)");
  if (input.daemon?.physicsBodies !== undefined)
    lines.push(
      "Physics bodies " + input.daemon.physicsBodies + " (daemon)" +
        (input.daemon.physicsStepMs !== undefined
          ? " · step " + input.daemon.physicsStepMs.toFixed(2) + " ms (daemon)"
          : ""),
    );
  else if (input.scene !== null)
    lines.push(
      "Physics bodies " + input.scene.bodies + " (" + input.scene.dynamicBodies +
        " dynamic, " + input.scene.colliders + " colliders, " + input.scene.joints +
        " joints — scene count; step ms needs daemon stats)",
    );
  return lines;
}

// --- Hot reload + file stat ---

export function scenePath(project: Project): string {
  return project.dir + "/assets/scenes/main.scene.json";
}

export interface FileStat {
  size: number;
  mtime: number;
  type: string;
  path: string;
}

/** Parse `sevyn files stat` output: size TAB mtime TAB type
 * TAB path per line (size -1 = missing). */
export function parseStatOutput(out: string): FileStat[] {
  const stats: FileStat[] = [];
  for (const line of out.split("\n")) {
    const parts = line.split("\t");
    if (parts.length < 4) continue;
    const size = parseInt(parts[0], 10);
    const mtime = parseInt(parts[1], 10);
    if (!isFinite(size) || !isFinite(mtime)) continue;
    stats.push({ size, mtime, type: parts[2], path: parts.slice(3).join("\t") });
  }
  return stats;
}

/** One stat call for many paths (asset sizes + scene watch). */
export function statManyCommand(paths: string[]): string {
  return "sevyn files stat " + paths.join(" ");
}

/** Hot-reload change key: size+mtime (mtime is seconds, so a
 * same-second same-size edit can slip — the manual Reload
 * button covers that, labeled in the panel). */
export function statKey(stat: FileStat | undefined): string {
  return stat === undefined ? "" : stat.size + ":" + stat.mtime;
}

/** Apply a reloaded scene preserving the selection by entity
 * name (camera is the fixed play camera, so it never moves). */
export function mergeHotReload(
  reloaded: SceneFile,
  selectedName: string | null,
): { scene: SceneFile; entityIndex: number } {
  const found =
    selectedName === null
      ? -1
      : reloaded.entities.findIndex((e) => e.name === selectedName);
  return { scene: reloaded, entityIndex: found >= 0 ? found : 0 };
}

// --- Daemon crash/log panel ---

/** sevyn-gamed supervisor log (init redirects daemon stdout/
 * stderr here; survives reboot). */
export const GAMED_LOG_PATH = "/data/logs/sevyn-gamed.log";

export function gamedLogLinesCommand(): string {
  return "sevyn files lines " + GAMED_LOG_PATH;
}

/** Ranged cat for the log tail (plain cat caps at 64 KB from
 * the start, which would hide the newest lines). */
export function gamedLogTailCommand(totalLines: number, tail = 40): string {
  const start = Math.max(1, totalLines - tail + 1);
  return "sevyn files cat " + GAMED_LOG_PATH + " " + start + " " + tail;
}

export function tailLines(text: string, count: number): string[] {
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  return lines.slice(Math.max(0, lines.length - count));
}

/** Last line that looks like a failure, or null. */
export function lastErrorLine(text: string): string | null {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/error|panic|failed|exited rc=[1-9]|respawn/i.test(lines[i]))
      return lines[i].trim();
  }
  return null;
}

/** Asset-row size label from a stat entry. */
export function formatBytes(size: number): string {
  if (size < 0) return "missing";
  if (size < 1024) return size + " B";
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + " KB";
  return (size / (1024 * 1024)).toFixed(1) + " MB";
}

// ------------------------------------------------------------------
// Gameplay scripting + shader-graph/material editor (0.7.0)
// Scripts attach to entities (entity.script) and run in
// play-in-editor through a restricted bridge {entity, dt, time,
// input, log}; network/host/eval access is rejected by the
// validator before save/run. Shader graphs compile to CPU
// preview + material params + a WGSL fragment function.
// ------------------------------------------------------------------

export interface ScriptComponent {
  path: string;
  hooks: string[];
}

export const SCRIPT_HOOKS = ["onStart", "onUpdate", "onCollide", "onTrigger"] as const;

const SCRIPT_BANNED: [RegExp, string][] = [
  [/\bfetch\s*\(/, "fetch (network) is not available to gameplay scripts"],
  [/\bXMLHttpRequest\b/, "XMLHttpRequest is not available to gameplay scripts"],
  [/\beval\s*\(/, "eval is not available to gameplay scripts"],
  [/\bFunction\s*\(/, "Function constructor is not available to gameplay scripts"],
  [/\brequire\s*\(/, "require is not available to gameplay scripts"],
  [/\bimport\s*\(/, "dynamic import is not available to gameplay scripts"],
  [/\bprocess\b/, "process is not available to gameplay scripts"],
  [/\bSevyn\s*\./, "host Sevyn APIs are not available to gameplay scripts"],
];

export function validateGameplayScript(source: string): { hooks: string[]; errors: string[] } {
  const errors: string[] = [];
  const hooks: string[] = [];
  for (const hook of SCRIPT_HOOKS) {
    if (new RegExp("\\b" + hook + "\\b").test(source)) hooks.push(hook);
  }
  if (hooks.length === 0) errors.push("script defines no hooks — export one of " + SCRIPT_HOOKS.join(", "));
  for (const [pattern, message] of SCRIPT_BANNED) {
    if (pattern.test(source)) errors.push(message);
  }
  if (source.length > 65536) errors.push("script exceeds 64 KiB limit");
  return { hooks, errors };
}

export function gameplayScriptTemplate(entityName: string): string {
  const safe = entityName.replace(/[^A-Za-z0-9 _-]/g, "") || "Entity";
  return (
    "// Gameplay script for " + safe + " (Sevyn Code 0.7.0)\n" +
    "// Hooks receive { entity, dt, time, input, log }.\n\n" +
    "export function onStart(ctx) {\n  ctx.log(\"" + safe + " started\");\n}\n\n" +
    "export function onUpdate(ctx) {\n" +
    "  const speed = 1.6;\n" +
    "  ctx.entity.position[0] += Math.sin(ctx.time * 0.7) * speed * ctx.dt;\n" +
    "  ctx.entity.rotationY = Math.cos(ctx.time * 0.7) > 0 ? Math.PI / 2 : -Math.PI / 2;\n" +
    "}\n\n" +
    "export function onCollide(ctx) {\n  ctx.log(\"collided with \" + (ctx.other || \"unknown\"));\n}\n"
  );
}

export interface ScriptContext {
  entity: SceneEntity;
  dt: number;
  time: number;
  input: Record<string, boolean>;
  other?: string;
  log: (message: string) => void;
}

export function runGameplayHook(source: string, hook: string, ctx: ScriptContext): string | null {
  const { hooks, errors } = validateGameplayScript(source);
  if (errors.length > 0) return errors[0];
  if (!hooks.includes(hook)) return "script has no " + hook + " hook";
  try {
    const body =
      source.replace(/export\s+function\s+/g, "function ").replace(/export\s+const\s+/g, "const ") +
      "\nreturn { " +
      SCRIPT_HOOKS.map((h) => h + ": typeof " + h + " === 'function' ? " + h + " : null").join(", ") +
      " };";
    // eslint-disable-next-line no-new-func
    const factory = new Function("Math", "JSON", body) as (
      math: Math,
      json: JSON,
    ) => Record<string, ((c: ScriptContext) => void) | null>;
    const fn = factory(Math, JSON)[hook];
    if (!fn) return "script has no " + hook + " hook";
    fn(ctx);
    return null;
  } catch (e) {
    return "script error: " + (e instanceof Error ? e.message : String(e));
  }
}

export function attachScript(scene: SceneFile, index: number, script: ScriptComponent): SceneFile {
  return { ...scene, entities: scene.entities.map((e, i) => (i === index ? { ...e, script } : e)) };
}

// --- Shader graph ---

export type ShaderNodeKind =
  | "color" | "scalar" | "time" | "uv" | "noise"
  | "multiply" | "add" | "mix" | "fresnel" | "output"
  // Engine v0.13.0 shader_graph.rs inputs (0.9.0): world
  // normal / view direction / dot product, matching the
  // engine graph's typed node set.
  | "normal" | "viewDir" | "dot";

export interface ShaderNode {
  id: string;
  kind: ShaderNodeKind;
  value?: [number, number, number];
  inputs: string[];
}

export interface ShaderGraph {
  name: string;
  nodes: ShaderNode[];
}

export interface CompiledMaterial {
  tint: [number, number, number, number];
  metallic: number;
  roughness: number;
  emissive: [number, number, number];
  wgsl: string;
  errors: string[];
}

export function validateShaderGraph(graph: ShaderGraph): string[] {
  const errors: string[] = [];
  const ids = new Set(graph.nodes.map((n) => n.id));
  if (ids.size !== graph.nodes.length) errors.push("duplicate node id");
  if (graph.nodes.filter((n) => n.kind === "output").length !== 1) {
    errors.push("graph needs exactly one output node");
  }
  for (const node of graph.nodes) {
    for (const input of node.inputs) {
      if (!ids.has(input)) errors.push(node.id + " reads missing node " + input);
    }
    if ((node.kind === "multiply" || node.kind === "add" || node.kind === "dot") && node.inputs.length !== 2) {
      errors.push(node.id + " (" + node.kind + ") needs 2 inputs");
    }
    if (node.kind === "mix" && node.inputs.length !== 3) {
      errors.push(node.id + " (mix) needs 3 inputs (a, b, t)");
    }
  }
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (id: string): boolean => {
    if (done.has(id)) return false;
    if (visiting.has(id)) return true;
    visiting.add(id);
    for (const input of byId.get(id)?.inputs ?? []) if (visit(input)) return true;
    visiting.delete(id);
    done.add(id);
    return false;
  };
  for (const node of graph.nodes) {
    if (visit(node.id)) {
      errors.push("graph has a cycle through " + node.id);
      break;
    }
  }
  return errors;
}

function evalNode(
  graph: ShaderGraph,
  id: string,
  uv: [number, number],
  time: number,
  memo: Map<string, [number, number, number]>,
): [number, number, number] {
  const cached = memo.get(id);
  if (cached) return cached;
  const node = graph.nodes.find((n) => n.id === id);
  if (!node) return [0, 0, 0];
  const input = (i: number): [number, number, number] =>
    node.inputs[i] ? evalNode(graph, node.inputs[i], uv, time, memo) : [0, 0, 0];
  let out: [number, number, number];
  switch (node.kind) {
    case "color":
      out = node.value ?? [1, 1, 1];
      break;
    case "scalar": {
      const v = node.value?.[0] ?? 0;
      out = [v, v, v];
      break;
    }
    case "time": {
      const v = 0.5 + 0.5 * Math.sin(time * (node.value?.[0] ?? 1));
      out = [v, v, v];
      break;
    }
    case "uv":
      out = [uv[0], uv[1], 0];
      break;
    case "noise": {
      const scale = node.value?.[0] ?? 8;
      const n =
        Math.abs(Math.sin(Math.floor(uv[0] * scale) * 127.1 + Math.floor(uv[1] * scale) * 311.7) * 43758.5453) % 1;
      out = [n, n, n];
      break;
    }
    case "multiply": {
      const a = input(0); const b = input(1);
      out = [a[0] * b[0], a[1] * b[1], a[2] * b[2]];
      break;
    }
    case "add": {
      const a = input(0); const b = input(1);
      out = [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
      break;
    }
    case "mix": {
      const a = input(0); const b = input(1);
      const t = Math.min(1, Math.max(0, input(2)[0]));
      out = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
      break;
    }
    case "fresnel": {
      const v = Math.pow(1 - Math.abs(uv[1] - 0.5) * 2, 2);
      out = [v, v, v];
      break;
    }
    case "normal":
      out = [0, 1, 0];
      break;
    case "viewDir":
      out = [0, 0, 1];
      break;
    case "dot": {
      const a = input(0); const b = input(1);
      const d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      out = [d, d, d];
      break;
    }
    case "output":
      out = input(0);
      break;
  }
  memo.set(id, out);
  return out;
}

export function previewShaderGraph(
  graph: ShaderGraph,
  uv: [number, number] = [0.5, 0.5],
  time = 0,
): [number, number, number] {
  const output = graph.nodes.find((n) => n.kind === "output");
  if (!output) return [0, 0, 0];
  return evalNode(graph, output.id, uv, time, new Map());
}

function nodeWgsl(node: ShaderNode): string {
  const v = node.value ?? [0, 0, 0];
  const inp = node.inputs.map((i) => "n_" + i.replace(/[^A-Za-z0-9_]/g, "_"));
  const name = "n_" + node.id.replace(/[^A-Za-z0-9_]/g, "_");
  switch (node.kind) {
    case "color":
      return `let ${name} = vec3<f32>(${v[0].toFixed(4)}, ${v[1].toFixed(4)}, ${v[2].toFixed(4)});`;
    case "scalar":
      return `let ${name} = vec3<f32>(${v[0].toFixed(4)});`;
    case "time":
      return `let ${name} = vec3<f32>(0.5 + 0.5 * sin(time * ${(v[0] || 1).toFixed(4)}));`;
    case "uv":
      return `let ${name} = vec3<f32>(uv, 0.0);`;
    case "noise":
      return `let ${name} = vec3<f32>(fract(sin(dot(floor(uv * ${(v[0] || 8).toFixed(1)}), vec2<f32>(127.1, 311.7))) * 43758.5453));`;
    case "multiply":
      return `let ${name} = ${inp[0]} * ${inp[1]};`;
    case "add":
      return `let ${name} = ${inp[0]} + ${inp[1]};`;
    case "mix":
      return `let ${name} = mix(${inp[0]}, ${inp[1]}, clamp(${inp[2]}.x, 0.0, 1.0));`;
    case "fresnel":
      return `let ${name} = vec3<f32>(pow(1.0 - abs(dot(normal, view_dir)), 2.0));`;
    case "normal":
      return `let ${name} = normal;`;
    case "viewDir":
      return `let ${name} = view_dir;`;
    case "dot":
      return `let ${name} = vec3<f32>(dot(${inp[0]}, ${inp[1]}));`;
    case "output":
      return `return ${inp[0]};`;
  }
}

export function compileShaderGraph(graph: ShaderGraph): CompiledMaterial {
  const errors = validateShaderGraph(graph);
  const preview = previewShaderGraph(graph, [0.5, 0.5], 0);
  const has = (kind: ShaderNodeKind) => graph.nodes.some((n) => n.kind === kind);
  const metallic = has("fresnel") ? 0.72 : has("noise") ? 0.18 : 0.05;
  const roughness = has("noise") ? 0.86 : has("fresnel") ? 0.32 : 0.58;
  const emissive: [number, number, number] = has("time")
    ? [preview[0] * 0.65, preview[1] * 0.65, preview[2] * 0.65]
    : [0, 0, 0];
  const ordered = [...graph.nodes].sort((a, b) => (a.kind === "output" ? 1 : b.kind === "output" ? -1 : 0));
  const wgsl =
    "// " + graph.name + " — generated by Sevyn Code shader graph\n" +
    "fn sevyn_material(uv: vec2<f32>, normal: vec3<f32>, view_dir: vec3<f32>, time: f32) -> vec3<f32> {\n" +
    ordered.map((n) => "  " + nodeWgsl(n)).join("\n") +
    "\n}\n";
  return {
    tint: [
      Math.min(1, Math.max(0, preview[0])),
      Math.min(1, Math.max(0, preview[1])),
      Math.min(1, Math.max(0, preview[2])),
      1,
    ],
    metallic,
    roughness,
    emissive,
    wgsl,
    errors,
  };
}

export const SHADER_PRESETS: ShaderGraph[] = [
  {
    name: "Wet Asphalt",
    nodes: [
      { id: "base", kind: "color", value: [0.07, 0.08, 0.1], inputs: [] },
      { id: "grain", kind: "noise", value: [26, 0, 0], inputs: [] },
      { id: "wet", kind: "fresnel", inputs: [] },
      { id: "sheen", kind: "color", value: [0.22, 0.3, 0.42], inputs: [] },
      { id: "grainMix", kind: "mix", inputs: ["base", "sheen", "grain"] },
      { id: "out", kind: "mix", inputs: ["grainMix", "sheen", "wet"] },
      { id: "output", kind: "output", inputs: ["out"] },
    ],
  },
  {
    name: "Neon Pulse",
    nodes: [
      { id: "base", kind: "color", value: [0.05, 0.1, 0.22], inputs: [] },
      { id: "glow", kind: "color", value: [0.15, 0.85, 1.0], inputs: [] },
      { id: "pulse", kind: "time", value: [2.4, 0, 0], inputs: [] },
      { id: "out", kind: "mix", inputs: ["base", "glow", "pulse"] },
      { id: "output", kind: "output", inputs: ["out"] },
    ],
  },
  {
    // Engine v0.13.0 shader_graph preset: rim from explicit
    // normal/viewDir/dot nodes instead of the fresnel shortcut.
    name: "Rim Light (v0.13)",
    nodes: [
      { id: "base", kind: "color", value: [0.1, 0.12, 0.2], inputs: [] },
      { id: "n", kind: "normal", inputs: [] },
      { id: "v", kind: "viewDir", inputs: [] },
      { id: "ndv", kind: "dot", inputs: ["n", "v"] },
      { id: "rimColor", kind: "color", value: [0.4, 0.8, 1.0], inputs: [] },
      { id: "rim", kind: "multiply", inputs: ["rimColor", "ndv"] },
      { id: "out", kind: "add", inputs: ["base", "rim"] },
      { id: "output", kind: "output", inputs: ["out"] },
    ],
  },
  {
    name: "Brushed Metal",
    nodes: [
      { id: "base", kind: "color", value: [0.52, 0.55, 0.6], inputs: [] },
      { id: "grain", kind: "noise", value: [64, 0, 0], inputs: [] },
      { id: "rim", kind: "fresnel", inputs: [] },
      { id: "grainMix", kind: "multiply", inputs: ["base", "grain"] },
      { id: "out", kind: "add", inputs: ["grainMix", "rim"] },
      { id: "output", kind: "output", inputs: ["out"] },
    ],
  },
];

export function applyMaterial(scene: SceneFile, index: number, material: CompiledMaterial): SceneFile {
  return {
    ...scene,
    entities: scene.entities.map((e, i) =>
      i === index
        ? {
            ...e,
            material: {
              tint: material.tint,
              metallic: material.metallic,
              roughness: material.roughness,
              emissive: material.emissive,
            },
          }
        : e,
    ),
  };
}

// --- sevyn-gamed host integration: frame stats + adaptive knobs ---

export interface GamedFrameStats {
  frameMsEma: number | null;
  fps: number | null;
  effectiveQuality: Record<string, unknown> | null;
  backend: string | null;
  device: string | null;
  software: boolean;
  adaptive: boolean | null;
}

export function parseGamedFrameStats(reply: unknown): GamedFrameStats | null {
  if (typeof reply !== "object" || reply === null) return null;
  const r = reply as Record<string, unknown>;
  if (r.ok !== true) return null;
  const frameMsEma =
    typeof r.frameMsEma === "number" && isFinite(r.frameMsEma) ? r.frameMsEma : null;
  return {
    frameMsEma,
    fps: frameMsEma && frameMsEma > 0 ? Math.round(1000 / frameMsEma) : null,
    effectiveQuality:
      typeof r.effectiveQuality === "object" && r.effectiveQuality !== null
        ? (r.effectiveQuality as Record<string, unknown>)
        : null,
    backend: typeof r.backend === "string" ? r.backend : null,
    device: typeof r.device === "string" ? r.device : null,
    software: r.software === true,
    adaptive: typeof r.adaptive === "boolean" ? r.adaptive : null,
  };
}

export interface AdaptiveKnobs {
  ceilingTier: number;
  adaptive: boolean;
  targetFrameMs: number;
}

export function adaptiveKnobsLabel(knobs: AdaptiveKnobs, stats: GamedFrameStats | null): string {
  const fps = stats?.fps ? stats.fps + " fps" : "fps unknown";
  const ema = stats?.frameMsEma != null ? stats.frameMsEma.toFixed(1) + " ms EMA" : "frame EMA unknown";
  return (
    "Adaptive: ceiling tier " + knobs.ceilingTier +
    (knobs.adaptive ? ", walk on" : ", walk off (fixed)") +
    ", target " + knobs.targetFrameMs + " ms · " + ema + " · " + fps +
    (stats?.software ? " · software adapter" : "")
  );
}

export function recommendCeilingTier(frameMsEma: number | null): number {
  if (frameMsEma === null || !isFinite(frameMsEma)) return 1;
  if (frameMsEma <= 11) return 2;
  if (frameMsEma <= 19) return 1;
  return 0;
}

// ------------------------------------------------------------------
// Editor depth (0.8.0): animation graph, sequencer, GI probe
// placement, navmesh bake + pathfinding, profiler percentiles /
// hitch detection, gameplay-script event bindings + state
// machines. Pure logic, unit-tested; GamePanel surfaces each.
// ------------------------------------------------------------------

// --- Animation graph ---
export interface AnimState { id: string; clip: string; speed: number; loop: boolean }
export interface AnimTransition { from: string; to: string; param: string; threshold: number; blendSeconds: number }
export interface AnimGraph { states: AnimState[]; transitions: AnimTransition[]; entry: string }
export function defaultAnimGraph(): AnimGraph {
  return {
    entry: "idle",
    states: [
      { id: "idle", clip: "idle", speed: 1, loop: true },
      { id: "walk", clip: "walk", speed: 1, loop: true },
      { id: "run", clip: "run", speed: 1.15, loop: true },
      { id: "attack", clip: "attack-light", speed: 1, loop: false },
      { id: "hit", clip: "hit-react", speed: 1, loop: false },
    ],
    transitions: [
      { from: "idle", to: "walk", param: "speed", threshold: 0.4, blendSeconds: 0.18 },
      { from: "walk", to: "run", param: "speed", threshold: 4.2, blendSeconds: 0.22 },
      { from: "run", to: "walk", param: "speed", threshold: -4.2, blendSeconds: 0.2 },
      { from: "walk", to: "idle", param: "speed", threshold: -0.4, blendSeconds: 0.18 },
      { from: "idle", to: "attack", param: "attack", threshold: 0.5, blendSeconds: 0.08 },
      { from: "walk", to: "attack", param: "attack", threshold: 0.5, blendSeconds: 0.08 },
      { from: "attack", to: "idle", param: "attackDone", threshold: 0.5, blendSeconds: 0.14 },
      { from: "idle", to: "hit", param: "hit", threshold: 0.5, blendSeconds: 0.05 },
      { from: "hit", to: "idle", param: "hitDone", threshold: 0.5, blendSeconds: 0.16 },
    ],
  };
}
export function validateAnimGraph(graph: AnimGraph): string[] {
  const errors: string[] = [];
  const ids = new Set(graph.states.map((s) => s.id));
  if (ids.size !== graph.states.length) errors.push("duplicate anim state id");
  if (!ids.has(graph.entry)) errors.push("entry state missing: " + graph.entry);
  for (const t of graph.transitions) {
    if (!ids.has(t.from)) errors.push("transition from missing state " + t.from);
    if (!ids.has(t.to)) errors.push("transition to missing state " + t.to);
    if (t.blendSeconds < 0 || t.blendSeconds > 2) errors.push(`blend ${t.from}->${t.to} out of range`);
  }
  const reachable = new Set([graph.entry]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const t of graph.transitions) {
      if (reachable.has(t.from) && !reachable.has(t.to)) { reachable.add(t.to); grew = true; }
    }
  }
  for (const s of graph.states) if (!reachable.has(s.id)) errors.push("unreachable anim state " + s.id);
  return errors;
}
/** Evaluate transitions from `current` against parameters.
 * Negative threshold means "param <= |threshold|". Returns the
 * next state + blend, or null to stay. */
export function evaluateAnimGraph(
  graph: AnimGraph, current: string, params: Record<string, number>,
): { to: string; blendSeconds: number } | null {
  for (const t of graph.transitions) {
    if (t.from !== current) continue;
    const v = params[t.param] ?? 0;
    const fires = t.threshold >= 0 ? v >= t.threshold : v <= Math.abs(t.threshold);
    if (fires) return { to: t.to, blendSeconds: t.blendSeconds };
  }
  return null;
}
/** 1D blend-space weights (idle/walk/run by speed). */
export function blendSpaceWeights(speed: number, points: [number, string][]): { state: string; weight: number }[] {
  const sorted = [...points].sort((a, b) => a[0] - b[0]);
  if (sorted.length === 0) return [];
  if (speed <= sorted[0][0]) return [{ state: sorted[0][1], weight: 1 }];
  if (speed >= sorted[sorted.length - 1][0]) return [{ state: sorted[sorted.length - 1][1], weight: 1 }];
  for (let i = 0; i < sorted.length - 1; i++) {
    const [a, sa] = sorted[i];
    const [b, sb] = sorted[i + 1];
    if (speed >= a && speed <= b) {
      const k = (speed - a) / Math.max(0.0001, b - a);
      return [{ state: sa, weight: 1 - k }, { state: sb, weight: k }];
    }
  }
  return [{ state: sorted[0][1], weight: 1 }];
}

// --- Sequencer ---
export interface SeqKey { time: number; value: number; ease: "linear" | "smooth" | "step" }
export interface SeqTrack { id: string; target: string; property: string; keys: SeqKey[] }
export interface Sequence { name: string; duration: number; tracks: SeqTrack[]; markers: { time: number; label: string }[] }
export function defaultSequence(): Sequence {
  return {
    name: "Intro dolly", duration: 6.5,
    tracks: [
      { id: "cam-y", target: "camera", property: "y", keys: [
        { time: 0, value: 15, ease: "smooth" }, { time: 2.2, value: 6, ease: "smooth" },
        { time: 4.2, value: 2.2, ease: "smooth" }, { time: 6.5, value: 7.5, ease: "linear" }] },
      { id: "title", target: "title", property: "opacity", keys: [
        { time: 0, value: 0, ease: "step" }, { time: 1.1, value: 1, ease: "smooth" },
        { time: 5.0, value: 1, ease: "smooth" }, { time: 5.4, value: 0, ease: "linear" }] },
    ],
    markers: [{ time: 0, label: "fade in" }, { time: 5.3, label: "blend to gameplay" }, { time: 6.5, label: "control" }],
  };
}
export function sampleSequence(seq: Sequence, time: number): Record<string, number> {
  const t = Math.min(seq.duration, Math.max(0, time));
  const out: Record<string, number> = {};
  for (const track of seq.tracks) {
    const keys = [...track.keys].sort((a, b) => a.time - b.time);
    if (keys.length === 0) continue;
    let value = keys[keys.length - 1].value;
    if (t <= keys[0].time) value = keys[0].value;
    else {
      for (let i = 0; i < keys.length - 1; i++) {
        const a = keys[i]; const b = keys[i + 1];
        if (t >= a.time && t <= b.time) {
          if (a.ease === "step") value = a.value;
          else {
            let k = (t - a.time) / Math.max(0.0001, b.time - a.time);
            if (a.ease === "smooth") k = k * k * (3 - 2 * k);
            value = a.value + (b.value - a.value) * k;
          }
          break;
        }
      }
    }
    out[track.target + "." + track.property] = value;
  }
  return out;
}
export function validateSequence(seq: Sequence): string[] {
  const errors: string[] = [];
  if (seq.duration <= 0) errors.push("sequence duration must be positive");
  for (const track of seq.tracks) {
    for (const key of track.keys) {
      if (key.time < 0 || key.time > seq.duration) errors.push(`${track.id} key at ${key.time}s outside duration`);
    }
  }
  return errors;
}

// --- GI probe placement ---
export interface ProbeGrid { probes: { x: number; y: number; z: number }[]; spacing: number; bounds: [number, number, number, number] }
/** Place irradiance probes on a grid over scene bounds, skipping
 * probes inside collider AABBs (they would sample black). */
export function placeProbes(
  bounds: [number, number, number, number], spacing: number, height: number,
  colliders: [number, number, number, number][],
): ProbeGrid {
  const probes: ProbeGrid["probes"] = [];
  const step = Math.max(1, spacing);
  for (let x = bounds[0] + step / 2; x < bounds[2]; x += step) {
    for (let z = bounds[1] + step / 2; z < bounds[3]; z += step) {
      const inside = colliders.some((c) => x >= c[0] && z >= c[1] && x <= c[2] && z <= c[3]);
      if (!inside) probes.push({ x, y: height, z });
    }
  }
  return { probes, spacing: step, bounds };
}
export function probeCoverage(grid: ProbeGrid): { count: number; densityPer100m2: number } {
  const area = Math.max(1, (grid.bounds[2] - grid.bounds[0]) * (grid.bounds[3] - grid.bounds[1]));
  return { count: grid.probes.length, densityPer100m2: Math.round((grid.probes.length / area) * 10000) / 100 };
}

// --- Navmesh bake + A* ---
export interface NavGrid { cols: number; rows: number; cell: number; origin: [number, number]; walkable: boolean[] }
export function bakeNavGrid(
  bounds: [number, number, number, number], cell: number,
  colliders: [number, number, number, number][], agentRadius = 0.4,
): NavGrid {
  const cols = Math.max(1, Math.ceil((bounds[2] - bounds[0]) / cell));
  const rows = Math.max(1, Math.ceil((bounds[3] - bounds[1]) / cell));
  const walkable: boolean[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = bounds[0] + (c + 0.5) * cell;
      const z = bounds[1] + (r + 0.5) * cell;
      const blocked = colliders.some((b) =>
        x >= b[0] - agentRadius && z >= b[1] - agentRadius &&
        x <= b[2] + agentRadius && z <= b[3] + agentRadius);
      walkable.push(!blocked);
    }
  }
  return { cols, rows, cell, origin: [bounds[0], bounds[1]], walkable };
}
export function navPath(
  grid: NavGrid, from: [number, number], to: [number, number],
): { points: [number, number][]; length: number } | null {
  const idx = (x: number, z: number) => {
    const c = Math.floor((x - grid.origin[0]) / grid.cell);
    const r = Math.floor((z - grid.origin[1]) / grid.cell);
    return c < 0 || r < 0 || c >= grid.cols || r >= grid.rows ? -1 : r * grid.cols + c;
  };
  const start = idx(from[0], from[1]);
  const goal = idx(to[0], to[1]);
  if (start < 0 || goal < 0 || !grid.walkable[start] || !grid.walkable[goal]) return null;
  const open = new Map<number, number>([[start, 0]]);
  const came = new Map<number, number>();
  const gScore = new Map<number, number>([[start, 0]]);
  const heuristic = (i: number) => {
    const c = i % grid.cols; const r = Math.floor(i / grid.cols);
    const gc = goal % grid.cols; const gr = Math.floor(goal / grid.cols);
    return Math.hypot(c - gc, r - gr) * grid.cell;
  };
  while (open.size > 0) {
    let current = -1; let best = Infinity;
    for (const [i, f] of open) if (f < best) { best = f; current = i; }
    if (current === goal) {
      const cells: number[] = [current];
      while (came.has(cells[0])) cells.unshift(came.get(cells[0]) as number);
      const points = cells.map((i) => [
        grid.origin[0] + ((i % grid.cols) + 0.5) * grid.cell,
        grid.origin[1] + (Math.floor(i / grid.cols) + 0.5) * grid.cell,
      ] as [number, number]);
      let length = 0;
      for (let i = 1; i < points.length; i++) length += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
      return { points, length };
    }
    open.delete(current);
    const cc = current % grid.cols; const cr = Math.floor(current / grid.cols);
    for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
      const nc = cc + dc; const nr = cr + dr;
      if (nc < 0 || nr < 0 || nc >= grid.cols || nr >= grid.rows) continue;
      const ni = nr * grid.cols + nc;
      if (!grid.walkable[ni]) continue;
      if (dc !== 0 && dr !== 0 && (!grid.walkable[cr * grid.cols + nc] || !grid.walkable[nr * grid.cols + cc])) continue;
      const g = (gScore.get(current) ?? Infinity) + Math.hypot(dc, dr) * grid.cell;
      if (g < (gScore.get(ni) ?? Infinity)) {
        gScore.set(ni, g);
        came.set(ni, current);
        open.set(ni, g + heuristic(ni));
      }
    }
  }
  return null;
}

// --- Profiler depth ---
export interface FrameProfile {
  count: number; meanMs: number; p50Ms: number; p95Ms: number; p99Ms: number;
  worstMs: number; hitches: number; budgetMs: number; verdict: string;
}
export function profileFrames(samples: number[], budgetMs = 16.7): FrameProfile {
  const sorted = [...samples].filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (sorted.length === 0) {
    return { count: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, worstMs: 0, hitches: 0, budgetMs, verdict: "no samples yet" };
  }
  const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  const hitches = sorted.filter((v) => v > budgetMs * 2).length;
  const p95 = pct(0.95);
  const verdict = p95 <= budgetMs ? `within ${budgetMs} ms budget at p95`
    : p95 <= budgetMs * 2 ? `over ${budgetMs} ms budget at p95 — adaptive walk should step down`
    : `far over ${budgetMs} ms budget at p95 — lower the ceiling tier`;
  return {
    count: sorted.length, meanMs: Math.round(mean * 100) / 100,
    p50Ms: pct(0.5), p95Ms: p95, p99Ms: pct(0.99),
    worstMs: sorted[sorted.length - 1], hitches, budgetMs, verdict,
  };
}
export function profilerDepthLines(samples: number[], budgetMs = 16.7): string[] {
  const p = profileFrames(samples, budgetMs);
  if (p.count === 0) return ["Profiler depth: no frame samples yet"];
  return [
    `Frames ${p.count} · mean ${p.meanMs} ms · p50 ${p.p50Ms} · p95 ${p.p95Ms} · p99 ${p.p99Ms} · worst ${p.worstMs}`,
    `Hitches (>2x budget): ${p.hitches} · ${p.verdict}`,
  ];
}

// --- Gameplay scripting depth: event bindings + state machine ---
export const SCRIPT_EVENTS = ["onSpawn", "onDespawn", "onDamage", "onInteract", "onTimer", "onEnterZone", "onExitZone"] as const;
export interface ScriptBinding { entity: string; event: string; handler: string }
export function validateScriptBindings(bindings: ScriptBinding[], entityNames: string[]): string[] {
  const errors: string[] = [];
  for (const b of bindings) {
    if (!entityNames.includes(b.entity)) errors.push(`binding targets missing entity ${b.entity}`);
    if (!(SCRIPT_EVENTS as readonly string[]).includes(b.event) &&
        !(SCRIPT_HOOKS as readonly string[]).includes(b.event)) {
      errors.push(`unknown script event ${b.event}`);
    }
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(b.handler)) errors.push(`invalid handler name ${b.handler}`);
  }
  return errors;
}
export interface ScriptStateMachine {
  states: string[]; initial: string;
  transitions: { from: string; event: string; to: string }[];
}
export function defaultScriptStateMachine(): ScriptStateMachine {
  return {
    states: ["patrol", "chase", "attack", "flee"],
    initial: "patrol",
    transitions: [
      { from: "patrol", event: "onEnterZone", to: "chase" },
      { from: "chase", event: "onInteract", to: "attack" },
      { from: "attack", event: "onTimer", to: "chase" },
      { from: "chase", event: "onExitZone", to: "patrol" },
      { from: "chase", event: "onDamage", to: "flee" },
      { from: "flee", event: "onTimer", to: "patrol" },
    ],
  };
}
export function stepScriptStateMachine(
  machine: ScriptStateMachine, current: string, event: string,
): string {
  const t = machine.transitions.find((tr) => tr.from === current && tr.event === event);
  return t ? t.to : current;
}
export function validateScriptStateMachine(machine: ScriptStateMachine): string[] {
  const errors: string[] = [];
  if (!machine.states.includes(machine.initial)) errors.push("initial state missing");
  for (const t of machine.transitions) {
    if (!machine.states.includes(t.from)) errors.push("transition from missing state " + t.from);
    if (!machine.states.includes(t.to)) errors.push("transition to missing state " + t.to);
  }
  return errors;
}
/** Scene XZ bounds (padded) + collider AABBs for probe/navmesh
 * editor surfaces. Entities without colliders contribute to
 * bounds only. */
export function sceneBoundsAndColliders(scene: SceneFile): {
  bounds: [number, number, number, number];
  colliders: [number, number, number, number][];
} {
  let minX = -10, minZ = -10, maxX = 10, maxZ = 10;
  const colliders: [number, number, number, number][] = [];
  for (const e of scene.entities) {
    const [x, , z] = e.position;
    minX = Math.min(minX, x - 4); maxX = Math.max(maxX, x + 4);
    minZ = Math.min(minZ, z - 4); maxZ = Math.max(maxZ, z + 4);
    if (e.collider && !e.collider.trigger) {
      const scale = e.scale ?? 1;
      const size = e.collider.size ?? [0.5, 0.5, 0.5];
      const hx = (e.collider.shape === "box" ? size[0] : size[0]) * scale;
      const hz = (e.collider.shape === "box" ? size[2] : size[0]) * scale;
      const ox = e.collider.offset?.[0] ?? 0;
      const oz = e.collider.offset?.[2] ?? 0;
      colliders.push([x + ox - hx, z + oz - hz, x + ox + hx, z + oz + hz]);
    }
  }
  return { bounds: [minX, minZ, maxX, maxZ], colliders };
}

/** Engine v0.13.0 editor surface summary (0.9.0): the systems
 * Sevyn Code can author/inspect against pin 2da7f554, with
 * honest wiring state. Shader graph nodes above compile to
 * WGSL today; navmesh/GI surfaces are the 0.8.0 editors;
 * virtual geometry/texture + import fidelity are engine
 * modules whose editor panels are not built yet. */
export const ENGINE_V013_SURFACES = [
  { id: "shader-graph", label: "Shader graph (normal/viewDir/dot)", state: "editor" },
  { id: "navmesh", label: "Navmesh bake + pathfinding", state: "editor" },
  { id: "probe-gi", label: "GI probe placement", state: "editor" },
  { id: "cinematic", label: "Cinematic sequencer + visemes", state: "editor" },
  { id: "virtual-geometry", label: "Virtual geometry (cluster DAG)", state: "engine-only" },
  { id: "virtual-texture", label: "Virtual texture (page residency)", state: "engine-only" },
  { id: "import-fidelity", label: "Import fidelity reports", state: "engine-only" },
] as const;
