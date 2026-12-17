// SevynOS v2 M4 — shared `sevyn` CLI helpers for the system apps.
//
// Sevyn.exec returns "<exit-code>\n<output>" (or an "ERR ..." string
// with no newline when the call is refused). These helpers parse that
// shape so each app reads the same way.
export function runCli(cmdline: string): { code: number; out: string } {
  const raw = Sevyn.exec(cmdline);
  const nl = raw.indexOf("\n");
  if (nl < 0) return { code: -1, out: raw };
  const code = parseInt(raw.slice(0, nl), 10);
  return { code: Number.isNaN(code) ? -1 : code, out: raw.slice(nl + 1) };
}

// Same shape as runCli, off the JS thread (M9 wifi scan/connect:
// a scan waits ~4 s and association ~10 s — a synchronous exec
// would freeze the UI for that long). The host's execAsync returns
// a Promise of the same "<exit-code>\n<output>" string.
export async function runCliAsync(
  cmdline: string,
): Promise<{ code: number; out: string }> {
  const raw = await Sevyn.execAsync(cmdline);
  const nl = raw.indexOf("\n");
  if (nl < 0) return { code: -1, out: raw };
  const code = parseInt(raw.slice(0, nl), 10);
  return { code: Number.isNaN(code) ? -1 : code, out: raw.slice(nl + 1) };
}

// execAsync with live lines: onLine gets each complete output
// line as it arrives (wifi connect ladder "note:" progress —
// Jamaica 2026-12-17, the note was the only thing the user
// ever saw because execAsync delivered nothing until the
// attempt ended, and a stale Store Settings then kept the
// note as the final toast). Falls back to runCliAsync on a
// host without execStream. The resolved {code,out} is the
// same shape; the caller MUST replace any progress line with
// the final verdict (wifiConnectError never returns a note).
export async function runCliStream(
  cmdline: string,
  onLine: (line: string) => void,
): Promise<{ code: number; out: string }> {
  if (typeof Sevyn.execStream !== "function") return runCliAsync(cmdline);
  let pending = "";
  const raw = await Sevyn.execStream(cmdline, (chunk: string) => {
    pending += chunk;
    let nl = pending.indexOf("\n");
    while (nl >= 0) {
      onLine(pending.slice(0, nl));
      pending = pending.slice(nl + 1);
      nl = pending.indexOf("\n");
    }
  });
  const nl = raw.indexOf("\n");
  if (nl < 0) return { code: -1, out: raw };
  const code = parseInt(raw.slice(0, nl), 10);
  return { code: Number.isNaN(code) ? -1 : code, out: raw.slice(nl + 1) };
}

// First `key=value` or `key: value` field in CLI output (update
// status prints channel=nightly; code status prints running: yes).
export function parseField(out: string, key: string): string | null {
  const m = out.match(new RegExp(key + "[=:][ ]?([^\\s]+)"));
  return m ? m[1] : null;
}
