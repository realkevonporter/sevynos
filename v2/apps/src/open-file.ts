// SevynOS v2 — the file an app was launched to open.
//
// Two ways a file reaches an app, both through the launch path:
//   - fresh launch: appd starts the host with --open <path>, and the
//     host exposes it as Sevyn.openFile (empty when the app was
//     launched without a file);
//   - already running: a single-instance app refuses a second launch,
//     so appd instead broadcasts "EVENT OPEN <id> <path>" and the
//     running host forwards it to JS through Sevyn.onAppEvent.
// An app reads the launch file once on mount (getOpenFile) and
// subscribes for the already-running case (subscribeOpenFile); both
// feed the same onOpen callback, so the app opens the file exactly
// once per delivery. The event parser is pure, so the unit test
// covers it without a host.

/** The file this app was launched to open, or null. */
export function getOpenFile(): string | null {
  if (typeof Sevyn === "undefined") return null;
  const open = Sevyn.openFile;
  return typeof open === "string" && open !== "" ? open : null;
}

/**
 * Parse an "EVENT OPEN <id> <path>" line for this app: the path when
 * the line names this app id, null otherwise. The path is the rest
 * of the line after the id, so a path with spaces survives intact.
 */
export function parseOpenEvent(line: string, appId: string): string | null {
  const prefix = "EVENT OPEN ";
  if (!line.startsWith(prefix)) return null;
  const rest = line.slice(prefix.length);
  const sp = rest.indexOf(" ");
  if (sp <= 0) return null;
  if (rest.slice(0, sp) !== appId) return null;
  const path = rest.slice(sp + 1);
  // A file to open is absolute; an http(s) URL is a page to open
  // (captive-portal sign-in via launchApp). appd rejects
  // anything else at LAUNCH; a relative path here is a malformed
  // event, not a file to open.
  if (path === "") return null;
  if (!path.startsWith("/") && !/^https?:\/\/[^\s]+$/i.test(path)) return null;
  return path;
}

/**
 * Subscribe to open-file deliveries for this app (the already-running
 * case). The handler is registered once per host — the shell's app
 * store is the only other onAppEvent user, and it runs in its own
 * host, so there is no clash.
 */
export function subscribeOpenFile(onOpen: (path: string) => void): void {
  if (typeof Sevyn === "undefined") return;
  Sevyn.onAppEvent((line: string) => {
    const path = parseOpenEvent(line, Sevyn.appId);
    if (path !== null) onOpen(path);
  });
}
