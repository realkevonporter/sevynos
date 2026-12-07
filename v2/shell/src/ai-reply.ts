// SevynOS v2 — the AI reply parsing, shared by the sidebar and Quick Ask.
//
// The daemon's reply shape (one-shot `sevyn ai ask` and chat turns
// alike): `allowed=<n> denied=<n> failed=<n>` counts, an optional
// `error=<...>` line, and the model's prose as `text=<escaped>`
// (WRITE escaping: \n for a newline, \\ for a backslash, \t for a
// tab). Moved out of AiSidebar.tsx unchanged so the Quick Ask
// popover parses the same reply with the same rules.

/** Unescape one daemon TEXT value back to real characters. */
export function unescapeText(s: string): string {
  return s.replace(/\\(\\|n|t)/g, (_m, e: string) =>
    e === "n" ? "\n" : e === "t" ? "\t" : "\\",
  );
}

export interface AiCounts {
  allowed: number;
  denied: number;
  failed: number;
  error: string | null;
}

/** The counts + error out of a daemon reply. */
export function parseCounts(out: string): AiCounts {
  const num = (key: string): number => {
    const m = out.match(new RegExp(key + "=(\\d+)"));
    return m ? parseInt(m[1], 10) : 0;
  };
  // [^\n]*, not (.*)$: the CLI output ends with a newline, and $ does
  // not match before it — the phase-1 (.*)$ never matched, so the
  // error never displayed. Same shape as parseText below.
  const em = out.match(/error=([^\n]*)/);
  return {
    allowed: num("allowed"),
    denied: num("denied"),
    failed: num("failed"),
    error: em ? em[1].trim() : null,
  };
}

/** The model's prose out of a daemon reply (null when absent/empty). */
export function parseText(out: string): string | null {
  const m = out.match(/text=([^\n]*)/);
  if (!m) return null;
  const text = unescapeText(m[1].trim());
  return text === "" ? null : text;
}

// The AI turn for a finished chat turn / one-shot ask: the model's
// prose (null when it acted without answering) plus the receipt line
// (only when an action ran — the mockup's third turn has prose and
// no receipt). Code 124 is the host exec timeout (the carve-out
// makes it unreachable for `ai chat` / `ai ask` in practice — the
// daemon times out first — but a hung CLI still reports it honestly).
export function aiTurnFor(
  code: number,
  out: string,
): {
  text: string | null;
  receipt: string | null;
  allowed: number;
  denied: number;
  failed: number;
} {
  if (code === 124)
    return {
      text: "The AI took too long — try a shorter task.",
      receipt: null,
      allowed: 0,
      denied: 0,
      failed: 0,
    };
  if (code !== 0) {
    const first = out
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l !== "");
    return {
      text: first ? "Error: " + first : "The AI could not be reached.",
      receipt: null,
      allowed: 0,
      denied: 0,
      failed: 0,
    };
  }
  const p = parseCounts(out);
  if (p.error) return { text: "Error: " + p.error, receipt: null, ...p };
  const prose = parseText(out);
  const acted = p.allowed + p.denied + p.failed > 0;
  if (!prose && !acted) return { text: "The AI took no actions.", receipt: null, ...p };
  return {
    text: prose,
    receipt: acted
      ? `Done — ${p.allowed} allowed, ${p.denied} denied, ${p.failed} failed.`
      : null,
    ...p,
  };
}
