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

export type TemplateId = "hello" | "counter" | "list";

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

function manifestJson(id: string, name: string): string {
  return (
    JSON.stringify(
      {
        color: "#5B5BD6",
        glyph: name.charAt(0).toUpperCase() || "A",
        id,
        name,
        permissions: [],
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
  const register =
    '\nAppRegistry.registerComponent("' + id + '", () => App);\n';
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
      files: [
        { path: "manifest.json", content: manifestJson(id, name) },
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
    return (
      "Fix this SevynOS app build problem and show the corrected code: " + ctx
    );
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
      error:
        "Shell syntax is not available — this terminal runs sevyn commands only.",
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

const LOCATED =
  /^(.+?\.(?:tsx?|jsx?|json|md)):(\d+)(?::(\d+))?\s*[-:]?\s*(.*)$/;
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
  return next.length > MAX_LOG_ENTRIES
    ? next.slice(next.length - MAX_LOG_ENTRIES)
    : next;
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
  return code === 0
    ? label + " succeeded"
    : label + " failed (exit " + code + ")";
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
  } catch { return null; }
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
    else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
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
  return out.split("\n").map((l) => l.trim().split(/\s+/).pop() ?? "")
    .filter((n) => n !== "" && n !== "." && n !== "..");
}
