/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Double-click install for .sevyn app bundles (Option B: verify,
 * prompt, install). Pure + injectable exec, so both Files and the
 * shell's DesktopIcons use it and the unit test drives it with a
 * fake exec — no React, no Sevyn import here.
 *
 * The flow: `sevyn app verify <bundle>` prints one key=value line
 * per field on stdout (the value is the rest of the line after the
 * first `=` — names may contain spaces and `=`), or a single
 * `error=<reason>` line with a non-zero exit code. The UI shows the
 * verify info in a confirm dialog; on Install it runs
 * `sevyn app install <bundle>`, whose success reply is
 * `installed <bundle-path>` (appd replies with the bundle path, not
 * the app id — sevyn-appd.c) — so the caller passes the id it
 * already learned from verify, and installBundle returns it.
 */

export type CliExec = (cmdline: string) => { code: number; out: string };

export type BundleSignature = "none" | "self-signed" | "trusted";

/** The verified identity of a bundle, as `sevyn app verify` reports it. */
export interface VerifyInfo {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly system: boolean;
  readonly signature: BundleSignature;
  /** The permissions the bundle requests, as listed by verify. */
  readonly permissions: readonly string[];
}

export type VerifyResult = ({ ok: true } & VerifyInfo) | { ok: false; error: string };

export type InstallResult = { ok: true; id: string } | { ok: false; error: string };

/** True when the path names a .sevyn bundle (extension, case-insensitive). */
export function isSevynBundle(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return false;
  return base.slice(dot).toLowerCase() === ".sevyn";
}

// Double-quote one CLI argument (the host's tokenizer strips the
// quotes and unescapes \" / \\, so names with spaces pass through
// intact — same helper as App.tsx quotePath / DesktopIcons q).
export function quoteShellArg(path: string): string {
  return '"' + path.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

/** The last path component ("/data/My App.sevyn" -> "My App.sevyn"). */
function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/**
 * Parse `sevyn app verify` stdout: one key=value line per field, the
 * value the rest of the line after the FIRST `=`; an `error=` line is
 * a failure. Missing/invalid fields are a failure with a clear error
 * — the caller shows it instead of offering Install.
 */
export function parseVerifyOutput(out: string): VerifyResult {
  const fields = new Map<string, string>();
  for (const line of out.split("\n")) {
    if (line === "") continue;
    const eq = line.indexOf("=");
    if (eq < 0) return { ok: false, error: "unexpected output from sevyn app verify" };
    fields.set(line.slice(0, eq), line.slice(eq + 1));
  }
  const error = fields.get("error");
  if (error !== undefined)
    return { ok: false, error: error === "" ? "could not verify bundle" : error };
  const id = fields.get("id");
  const name = fields.get("name");
  const version = fields.get("version");
  const system = fields.get("system");
  const signature = fields.get("signature");
  const permissions = fields.get("permissions");
  if (id === undefined || id === "")
    return { ok: false, error: "verify output is missing the app id" };
  if (name === undefined || name === "")
    return { ok: false, error: "verify output is missing the app name" };
  if (version === undefined || version === "")
    return { ok: false, error: "verify output is missing the app version" };
  if (system !== "0" && system !== "1")
    return { ok: false, error: "verify output has an invalid system value" };
  if (signature !== "none" && signature !== "self-signed" && signature !== "trusted")
    return { ok: false, error: "verify output has an invalid signature value" };
  if (permissions === undefined)
    return { ok: false, error: "verify output is missing the permissions" };
  return {
    ok: true,
    id,
    name,
    version,
    system: system === "1",
    signature,
    permissions:
      permissions === ""
        ? []
        : permissions
            .split(",")
            .map((p) => p.trim())
            .filter((p) => p !== ""),
  };
}

/** The `error=` line in verify output, or null when there is none. */
function verifyErrorLine(out: string): string | null {
  for (const line of out.split("\n")) {
    if (line.startsWith("error=")) return line.slice("error=".length);
  }
  return null;
}

/**
 * Verify a bundle through the CLI. A non-zero exit is a failure
 * carrying the loader's `error=` reason (or the raw output, or a
 * fallback naming the file); exit 0 parses the field lines.
 */
export function verifyBundle(exec: CliExec, path: string): VerifyResult {
  const { code, out } = exec("sevyn app verify " + quoteShellArg(path));
  if (code !== 0) {
    const reason = verifyErrorLine(out);
    if (reason !== null && reason !== "") return { ok: false, error: reason };
    const trimmed = out.trim();
    if (trimmed !== "") return { ok: false, error: trimmed };
    return { ok: false, error: "could not verify " + baseName(path) };
  }
  return parseVerifyOutput(out);
}

/**
 * Install a bundle through the CLI. `id` is the app id from verify
 * (the install reply carries the bundle path, not the id, so the
 * caller supplies it — it is what the status line names). A
 * non-zero exit is a failure; an `ERR <reason>` reply line is
 * unwrapped to the reason.
 */
export function installBundle(exec: CliExec, path: string, id: string): InstallResult {
  const { code, out } = exec("sevyn app install " + quoteShellArg(path));
  const line = out.trim();
  if (code === 0 && (line === "installed" || line.startsWith("installed ")))
    return { ok: true, id };
  if (line.startsWith("ERR ")) return { ok: false, error: line.slice(4) };
  if (line !== "") return { ok: false, error: line };
  return { ok: false, error: "could not install " + baseName(path) };
}
