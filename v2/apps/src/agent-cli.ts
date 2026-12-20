// Typed-actions CLI parsing (A4) — pure, shared by the Settings
// copies. The daemon's `sevyn agent ...` verbs print tagged JSON
// lines (PENDING <json>, RECEIPT <json>, GRANT <json>,
// ACTION <json>) with an `OK <count>=<n>` trailer the CLI strips
// to a bare count line; key=value lines are also accepted.
// Parsers are deliberately tolerant (unknown fields ignored,
// plain lines kept as text) so a daemon format addition never
// breaks the consent surface. The Fabric Settings bundle is
// self-contained, so src/settings/agent-cli.ts is a byte-identical
// copy — the parity test pins them together.

export interface PendingConsent {
  id: string;
  app: string;
  action: string;
  risk: string;
  summary: string;
  god: boolean;
  // Consent-visible params (daemon-redacted), rendered on the card
  // so the user sees the exact target, not just the description.
  params: Record<string, unknown>;
  // "awaiting_confirm" when the daemon's God two-step is armed.
  stage: string;
}

export interface AgentReceipt {
  id: string;
  app: string;
  action: string;
  risk: string;
  ok: boolean | null;
  summary: string;
}

export interface AgentGrant {
  app: string;
  action: string;
  mode: string;
  tier: string;
}

export interface AgentActionInfo {
  app: string;
  name: string;
  risk: string;
  description: string;
  // Effective grant mode from the daemon's ACTION line, when sent.
  mode: string;
}

export interface MemoryEntry {
  id: string;
  text: string;
}

export interface MemoryState {
  enabled: boolean | null;
  entries: MemoryEntry[];
}

/** Parse `key=value` pairs from a line. A trailing free-text key
 * (summary/text/description) swallows the rest of the line, so
 * plain-English summaries with spaces survive. */
export function parseKvLine(
  line: string,
  freeTextKeys: string[] = ["summary", "text", "description"],
): Record<string, string> {
  const out: Record<string, string> = {};
  let rest = line.trim();
  // Drop a leading record tag (PENDING / RECEIPT / GRANT / ...).
  const tag = rest.match(/^[A-Z][A-Z_-]*\s+(?=[a-z_]+=)/);
  if (tag) rest = rest.slice(tag[0].length);
  while (rest.length > 0) {
    const m = rest.match(/^([a-z_]+)=/);
    if (!m) break;
    const key = m[1];
    rest = rest.slice(m[0].length);
    if (freeTextKeys.includes(key)) {
      out[key] = rest.trim();
      break;
    }
    const sp = rest.indexOf(" ");
    if (sp < 0) {
      out[key] = rest.trim();
      break;
    }
    out[key] = rest.slice(0, sp);
    rest = rest.slice(sp + 1).trimStart();
  }
  return out;
}

/** A tagged JSON line (`PENDING {...}`) as an object, or null. */
export function parseJsonLine(line: string, tag: string): Record<string, unknown> | null {
  const t = line.trim();
  const body = t.startsWith(tag + " ") ? t.slice(tag.length + 1).trim() : t;
  if (!body.startsWith("{")) return null;
  try {
    const obj = JSON.parse(body) as unknown;
    return obj !== null && typeof obj === "object" && !Array.isArray(obj)
      ? (obj as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function str(v: unknown): string {
  return typeof v === "string" ? v : v === undefined || v === null ? "" : String(v);
}

export function parsePending(out: string): PendingConsent[] {
  const pending: PendingConsent[] = [];
  for (const raw of out.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("PENDING ") && !line.startsWith("PENDING{")) continue;
    const json = parseJsonLine(line, "PENDING");
    if (json !== null) {
      if (!str(json.id)) continue;
      pending.push({
        id: str(json.id),
        app: str(json.app ?? json.appId),
        action: str(json.action ?? json.name),
        risk: str(json.risk ?? json.effectiveRisk) || "sensitive",
        summary:
          str(json.summary ?? json.description ?? json.text) ||
          "Let the AI run " + str(json.action ?? "an action") + "?",
        god: json.god === true || json.godMode === true || json.god === 1,
        params:
          json.params !== null && typeof json.params === "object"
            ? (json.params as Record<string, unknown>)
            : {},
        stage: str(json.stage) || "awaiting",
      });
      continue;
    }
    const kv = parseKvLine(line);
    if (!kv.id) continue;
    pending.push({
      id: kv.id,
      app: kv.app ?? "",
      action: kv.action ?? "",
      risk: kv.risk ?? "sensitive",
      summary:
        kv.summary ??
        "Let the AI run " + (kv.action ?? "an action") + (kv.app ? " in " + kv.app : "") + "?",
      god: kv.god === "1" || kv.god === "on" || kv.god === "true",
      params: {},
      stage: kv.stage ?? "awaiting",
    });
  }
  return pending;
}

export function parseReceipts(out: string): AgentReceipt[] {
  const receipts: AgentReceipt[] = [];
  for (const raw of out.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    if (/^receipts=\d+\b/.test(line)) continue;
    if (/^no (agent )?activity/i.test(line)) continue;
    const json = parseJsonLine(line, "RECEIPT");
    if (json !== null) {
      const result = str(json.result ?? json.status ?? json.outcome).toLowerCase();
      receipts.push({
        id: str(json.id),
        app: str(json.app ?? json.appId),
        action: str(json.action ?? json.name),
        risk: str(json.risk ?? json.effectiveRisk),
        ok:
          typeof json.ok === "boolean"
            ? json.ok
            : result === ""
              ? null
              : ["ok", "allowed", "done", "success", "ran"].includes(result),
        summary:
          str(json.summary ?? json.text) ||
          [str(json.description), str(json.message)]
            .filter((x) => x !== "")
            .join(" — ") ||
          str(json.action ?? json.name) ||
          line,
      });
      continue;
    }
    const kv = parseKvLine(line);
    if (kv.summary || kv.text || kv.action) {
      const result = (kv.result ?? kv.status ?? kv.outcome ?? "").toLowerCase();
      receipts.push({
        id: kv.id ?? "",
        app: kv.app ?? "",
        action: kv.action ?? "",
        risk: kv.risk ?? "",
        ok:
          result === ""
            ? null
            : ["ok", "allowed", "done", "success", "ran"].includes(result),
        summary: kv.summary ?? kv.text ?? kv.action ?? line,
      });
    } else {
      // A plain receipt line (✓ ... / ✕ ...) is already the
      // plain-English summary; show it as-is.
      receipts.push({
        id: "",
        app: "",
        action: "",
        risk: "",
        ok: line.startsWith("✓") ? true : line.startsWith("✕") ? false : null,
        summary: line,
      });
    }
  }
  return receipts;
}

export function parseGrants(out: string): AgentGrant[] {
  const grants: AgentGrant[] = [];
  for (const raw of out.split("\n")) {
    const line = raw.trim();
    if (line === "" || /^grants=\d+\b/.test(line)) continue;
    const json = parseJsonLine(line, "GRANT");
    if (json !== null && str(json.app ?? json.appId)) {
      grants.push({
        app: str(json.app ?? json.appId),
        action: str(json.action) || "*",
        mode: str(json.mode) || "ask",
        tier: str(json.tier ?? json.risk),
      });
      continue;
    }
    const kv = parseKvLine(line, []);
    if (kv.app && (kv.action || kv.mode)) {
      grants.push({ app: kv.app, action: kv.action ?? "*", mode: kv.mode ?? "ask", tier: kv.tier ?? "" });
      continue;
    }
    const parts = line.replace(/^GRANT\s+/, "").split(/\s+/);
    if (parts.length >= 3) {
      grants.push({ app: parts[0], action: parts[1], mode: parts[2], tier: "" });
    }
  }
  return grants;
}

export function parseActions(out: string, defaultApp = ""): AgentActionInfo[] {
  const actions: AgentActionInfo[] = [];
  for (const raw of out.split("\n")) {
    const line = raw.trim();
    if (line === "" || /^actions=\d+\b/.test(line)) continue;
    const json = parseJsonLine(line, "ACTION");
    if (json !== null) {
      const nested =
        (json.agent as Record<string, unknown> | undefined)?.actions ??
        json.actions;
      if (Array.isArray(nested)) {
        const owner = str(json.app ?? json.appId ?? json.id) || defaultApp;
        for (const entry of nested as Record<string, unknown>[]) {
          if (str(entry.name)) {
            actions.push({
              app: owner,
              name: str(entry.name),
              risk: str(entry.risk) || "routine",
              description: str(entry.description),
              mode: str(entry.grant ?? entry.mode),
            });
          }
        }
        continue;
      }
      if (str(json.name ?? json.action)) {
        actions.push({
          app: str(json.app ?? json.appId) || defaultApp,
          name: str(json.name ?? json.action),
          risk: str(json.risk) || "routine",
          description: str(json.description ?? json.summary),
          mode: str(json.grant ?? json.mode),
        });
        continue;
      }
    }
    const kv = parseKvLine(line);
    const name = kv.name ?? kv.action;
    if (name) {
      actions.push({
        app: kv.app ?? defaultApp,
        name,
        risk: kv.risk ?? "routine",
        description: kv.description ?? kv.summary ?? "",
        mode: kv.grant ?? kv.mode ?? "",
      });
      continue;
    }
    const parts = line.replace(/^ACTION\s+/, "").split(/\s+/);
    if (parts.length >= 2 && /^[a-z_]+$/.test(parts[0])) {
      actions.push({
        app: defaultApp,
        name: parts[0],
        risk: parts[1],
        description: parts.slice(2).join(" "),
        mode: "",
      });
    }
  }
  return actions;
}

export function parseMemory(out: string): MemoryState {
  let enabled: boolean | null = null;
  const entries: MemoryEntry[] = [];
  for (const raw of out.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    const json = parseJsonLine(line, "MEMORY");
    if (json !== null) {
      if (typeof json.enabled === "boolean") enabled = json.enabled;
      if (Array.isArray(json.entries)) {
        for (const entry of json.entries as Record<string, unknown>[]) {
          if (str(entry.text)) {
            entries.push({
              id: str(entry.id) || String(entries.length + 1),
              text: str(entry.text),
            });
          }
        }
      } else if (str(json.text)) {
        entries.push({
          id: str(json.id) || String(entries.length + 1),
          text: str(json.text),
        });
      }
      continue;
    }
    const kv = parseKvLine(line);
    if (kv.memory === "on" || kv.memory === "off") {
      enabled = kv.memory === "on";
      continue;
    }
    if (kv.enabled !== undefined) {
      enabled = kv.enabled === "1" || kv.enabled === "on" || kv.enabled === "true";
      if (!kv.text) continue;
    }
    const m = line.match(/^memory:\s*(on|off|enabled|disabled)\b/i);
    if (m) {
      enabled = /^(on|enabled)$/i.test(m[1]);
      continue;
    }
    if (/^memory (is )?(on|off)\b/i.test(line)) {
      enabled = /\bon\b/i.test(line);
      continue;
    }
    if (kv.text) {
      entries.push({ id: kv.id ?? String(entries.length + 1), text: kv.text });
      continue;
    }
    if (/^no memor/i.test(line) || /^entries=\d+$/.test(line)) continue;
    const plain = line.replace(/^(MEMORY\s+|[-*]\s+|\d+[.)]\s+)/, "");
    if (plain !== "" && !/^[a-z_]+=\d+$/.test(plain)) {
      entries.push({ id: String(entries.length + 1), text: plain });
    }
  }
  return { enabled, entries };
}

/** Double-quote one CLI argument (host tokenizer strips quotes). */
export function quoteArg(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

export const agentCommands = {
  pending: "sevyn agent pending",
  receipts: (n = 20): string => "sevyn agent receipts " + n,
  grants: "sevyn agent grants",
  actions: (app?: string): string =>
    "sevyn agent actions" + (app ? " " + quoteArg(app) : ""),
  consent: (id: string, answer: "allow" | "deny" | "always" | "confirm"): string =>
    "sevyn agent consent " + quoteArg(id) + " " + answer,
  grant: (app: string, action: string, mode: string): string =>
    "sevyn agent grant " + quoteArg(app) + " " + quoteArg(action) + " " + mode,
  memoryList: "sevyn agent memory list",
  memoryEnable: "sevyn agent memory enable",
  memoryDisable: "sevyn agent memory disable",
  memoryAdd: (text: string): string => "sevyn agent memory add " + quoteArg(text),
  memoryDelete: (id: string): string => "sevyn agent memory delete " + quoteArg(id),
};

/** Plain risk label for consent cards and grant rows. */
export function riskLabel(risk: string): string {
  if (risk === "destructive") return "Destructive — always asks";
  if (risk === "sensitive") return "Sensitive — asks first";
  return "Routine";
}
