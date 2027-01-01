// SevynOS v2 — Sevyn ID login flow driver (PR 2).
//
// The shell-side OIDC flow, shared by onboarding, Messages, and
// Calls: run `sevyn id begin` to build the authorize URL, open it
// as a PRIVATE tab in the SevynOS Browser (WPE/sevyn-webd — the
// old Chromium popup is gone, no fallback), capture the
// authorization response out of THAT tab's URL only (polled via
// `sevyn web tabs`), close the private tab, then run
// `sevyn id exchange`. The caller presents the Browser window
// (Sevyn.launchApp("browser")); open-tab already made the private
// auth tab the active one.
//
// The driver never sees a secret: the PKCE verifier lives in the
// pending record (C only), the code goes straight from the tab URL
// into the `exchange` argv, and the tokens never leave `sevyn.c`.
// It is framework-free (no React) so the node test drives it
// directly against the mock IdP; the React glue (mirroring state
// into component state, mounting the WebView) is a few lines in the
// calling screen.
//
// Hermes note: the shell bundle runs in Hermes 0.13, which has no
// WHATWG URL API — query parsing here is hand-rolled
// (decodeURIComponent only), never `new URL` / URLSearchParams.
// The node test may use URL freely; this module must not.

export type SevynIdFlowState = "idle" | "loading" | "capturing" | "done" | "error";

/** A navigation report for the auth tab (url + tabId). The poll
 *  is the primary capture signal now; this stays for callers that
 *  observe the tab directly, and is ignored unless tabId matches
 *  the private auth tab this flow opened. */
export interface SevynIdNavState {
  url: string;
  tabId?: string | null;
}

export interface SevynIdFlowDeps {
  /** Raw Sevyn.exec answer: "<exit-code>\n<output>" (or an "ERR ..."
   *  string when the call is refused). Defaults to the host's
   *  Sevyn.exec; the test injects a fake. */
  exec?: (cmdline: string) => string;
  /** Timer injection (defaults are the globals — the shell has
   *  setTimeout, no setInterval; the poll self-reschedules). */
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (timer: unknown) => void;
  /** Tabs-poll interval in ms (default 1000). */
  pollMs?: number;
  /** Fired on every state transition (the calling screen mirrors
   *  it into React state and reads the getters for detail). */
  onState?: (state: SevynIdFlowState) => void;
  /** The begin command (default "sevyn id begin"). The comms
   *  Sevyn ID flow (P3) passes "sevyn comms sevynid begin" — the
   *  driver is the same shape, the IdP is MAS instead of Zitadel. */
  beginCmd?: string;
  /** Flag appended when start(true) runs (default " --create" —
   *  the Zitadel registration entry). The MAS flow has no create
   *  flag (registration happens at Zitadel via the upstream), so
   *  the comms flow passes "". */
  createFlag?: string;
  /** Extract the authorize URL from the begin output (default:
   *  the `authorize_url=` line `sevyn id begin` prints). The
   *  comms flow parses the daemon's JSON reply instead. */
  parseBegin?: (out: string) => string | null;
  /** The exchange command (default "sevyn id exchange"). The
   *  comms flow passes "sevyn comms sevynid exchange". */
  exchangeCmd?: string;
  /** Extract the signed-in identity from the exchange output
   *  (default: the `handle=… verified=…` line `sevyn id
   *  exchange` prints). The comms flow parses the daemon's JSON
   *  reply (userId + derived Sevyn ID email) instead. */
  parseExchange?: (out: string) => { handle: string; verified: boolean } | null;
}

// Default poll interval (`sevyn web tabs` every 1 s while
// waiting for the redirect).
export const SEVYN_ID_POLL_MS = 1000;

// Double-quote one CLI argument (the host's tokenizer strips the
// quotes and unescapes \" / \\ — same helper as order-store.ts and
// DesktopIcons.tsx; each file carries its own copy).
function q(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

// --- CLI plumbing (the webview.js runCli shape, in TS):
// Sevyn.exec returns "<exit-code>\n<output>" (or an "ERR ..." string
// with no newline when the call is refused).
function runCli(
  execFn: (cmdline: string) => string,
  cmdline: string,
): { code: number; out: string } {
  const raw = execFn(cmdline);
  const nl = raw.indexOf("\n");
  if (nl < 0) return { code: -1, out: raw };
  const code = parseInt(raw.slice(0, nl), 10);
  return { code: Number.isNaN(code) ? -1 : code, out: raw.slice(nl + 1) };
}

/** The `authorize_url=…` line `sevyn id begin` prints, or null. */
export function parseAuthorizeUrl(out: string): string | null {
  const lines = out.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].indexOf("authorize_url=") === 0) {
      return lines[i].slice("authorize_url=".length).trim();
    }
  }
  return null;
}

// Hand-rolled query parsing (Hermes has no URLSearchParams — see
// the header). Malformed %-escapes keep their raw text rather than
// throwing.
export function parseQuery(query: string): { [key: string]: string } {
  const out: { [key: string]: string } = {};
  const pairs = query.split("&");
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    if (pair === "") continue;
    const eq = pair.indexOf("=");
    const rawKey = eq < 0 ? pair : pair.slice(0, eq);
    const rawVal = eq < 0 ? "" : pair.slice(eq + 1);
    let key = rawKey;
    let val = rawVal;
    try {
      key = decodeURIComponent(rawKey);
    } catch {
      key = rawKey;
    }
    try {
      val = decodeURIComponent(rawVal);
    } catch {
      val = rawVal;
    }
    out[key] = val;
  }
  return out;
}

export type CallbackParse = { code: string; state: string } | { error: string };

/** Parse a tab URL against the redirect URI `begin` issued.
 *  Null when the URL is not the callback at all; `{error}` when it
 *  is the callback but carries an IdP error (or no code/state). */
export function parseCallback(url: string, redirectUri: string): CallbackParse | null {
  let u = url;
  const hash = u.indexOf("#");
  if (hash >= 0) u = u.slice(0, hash);
  if (u.indexOf(redirectUri) !== 0) return null;
  const rest = u.slice(redirectUri.length);
  if (rest === "") return { error: "incomplete" };
  if (rest.charAt(0) !== "?") return null;
  const q = parseQuery(rest.slice(1));
  if (q.error) return { error: q.error };
  if (q.code && q.state) return { code: q.code, state: q.state };
  return { error: "incomplete" };
}

/** The default exchange-result parse: the `handle=… verified=…`
 *  line `sevyn id exchange` prints. */
export function defaultParseExchange(out: string): {
  handle: string;
  verified: boolean;
} | null {
  const m = out.match(/handle=([^\s]+)\s+verified=([01])/);
  if (!m) return null;
  return { handle: m[1], verified: m[2] === "1" };
}

/** Tabs from `sevyn web tabs` JSON ({tabs:[{id,url,private}]}).
 *  Malformed output yields no tabs — never a guessed capture. */
export function parseWebTabs(
  out: string,
): { id: string; url: string; private: boolean }[] {
  try {
    const data = JSON.parse(out) as { tabs?: unknown };
    if (!data || !Array.isArray(data.tabs)) return [];
    const tabs: { id: string; url: string; private: boolean }[] = [];
    for (const t of data.tabs as { id?: unknown; url?: unknown; private?: unknown }[]) {
      if (t && typeof t.id === "string" && typeof t.url === "string") {
        tabs.push({ id: t.id, url: t.url, private: t.private === true });
      }
    }
    return tabs;
  } catch {
    return [];
  }
}

/** The tab id from `sevyn web open-tab` JSON ({tab:{id,…}}). */
export function parseOpenedTabId(out: string): string | null {
  try {
    const data = JSON.parse(out) as { tab?: { id?: unknown } };
    return data && data.tab && typeof data.tab.id === "string" && data.tab.id
      ? data.tab.id
      : null;
  } catch {
    return null;
  }
}

// A code/state that is safe to pass as one argv token: no
// whitespace, control characters, quotes, or backslashes (the C
// verb enforces the same boundary — this is the driver's half).
function validTokenArg(s: string): boolean {
  return /^[A-Za-z0-9\-._~!$&'()*+,;=:@/]+$/.test(s);
}

export class SevynIdFlow {
  private readonly execFn: (cmdline: string) => string;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (timer: unknown) => void;
  private readonly pollMs: number;
  private readonly onStateCb: ((state: SevynIdFlowState) => void) | null;
  private readonly beginCmdValue: string;
  private readonly createFlagValue: string;
  private readonly parseBeginFn: (out: string) => string | null;
  private readonly exchangeCmdValue: string;
  private readonly parseExchangeFn: (
    out: string,
  ) => { handle: string; verified: boolean } | null;

  private flowState: SevynIdFlowState = "idle";
  private authorizeUrlValue = "";
  private redirectUriValue = "";
  private issuedStateValue = "";
  private handleValue = "";
  private verifiedValue = false;
  private errorValue = "";
  private pollTimer: unknown = null;
  private authTabIdValue = "";

  constructor(deps: SevynIdFlowDeps = {}) {
    this.execFn =
      deps.exec ||
      ((cmdline: string): string => {
        try {
          const host = (globalThis as unknown as { Sevyn?: { exec?: unknown } }).Sevyn;
          if (host && typeof host.exec === "function") {
            return (host.exec as (c: string) => string)(cmdline);
          }
        } catch {
          // Fall through to the no-host error below.
        }
        return "ERR no Sevyn host";
      });
    this.setTimeoutFn =
      deps.setTimeoutFn || ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
    this.clearTimeoutFn =
      deps.clearTimeoutFn ||
      ((timer: unknown): void => {
        // The default timer is the global setTimeout's handle; the
        // global clearTimeout accepts it in both the shell (a
        // number) and node (a Timeout object).
        (clearTimeout as (t: unknown) => void)(timer);
      });
    this.pollMs = deps.pollMs !== undefined ? deps.pollMs : SEVYN_ID_POLL_MS;
    this.onStateCb = deps.onState || null;
    this.beginCmdValue = deps.beginCmd || "sevyn id begin";
    this.createFlagValue = deps.createFlag !== undefined ? deps.createFlag : " --create";
    this.parseBeginFn = deps.parseBegin || parseAuthorizeUrl;
    this.exchangeCmdValue = deps.exchangeCmd || "sevyn id exchange";
    this.parseExchangeFn = deps.parseExchange || defaultParseExchange;
  }

  get state(): SevynIdFlowState {
    return this.flowState;
  }

  /** The authorize URL opened in the private Browser tab (set
   *  once `begin` succeeds; empty before that). Never rendered
   *  as text or logged by callers. */
  get authorizeUrl(): string {
    return this.authorizeUrlValue;
  }

  /** The private webd tab this flow opened (empty before start
   *  and after capture/cancel closes it). */
  get authTabId(): string {
    return this.authTabIdValue;
  }

  /** The signed-in handle once the flow reaches "done". */
  get handle(): string {
    return this.handleValue;
  }

  get verified(): boolean {
    return this.verifiedValue;
  }

  /** Plain-language reason once the flow reaches "error". */
  get errorMessage(): string {
    return this.errorValue;
  }

  /** Start (or restart) the flow. A second start while one is
   *  running is a no-op; after "done"/"error" it runs a fresh
   *  `begin` (fresh PKCE). */
  start(create: boolean): void {
    if (this.flowState === "loading" || this.flowState === "capturing") return;
    this.reset();
    const res = runCli(
      this.execFn,
      this.beginCmdValue + (create ? this.createFlagValue : ""),
    );
    if (res.code !== 0) {
      this.fail(
        "Could not start sign-in — the Sevyn ID service did not answer. Try again.",
      );
      return;
    }
    const url = this.parseBeginFn(res.out);
    if (!url) {
      this.fail("Could not start sign-in — the authorize URL was empty. Try again.");
      return;
    }
    const queryPart = url.split("?")[1] || "";
    const query = parseQuery(queryPart);
    const redirect = query.redirect_uri || "";
    const state = query.state || "";
    if (!redirect || !state) {
      this.fail("Could not start sign-in — the authorize URL was incomplete. Try again.");
      return;
    }
    this.authorizeUrlValue = url;
    this.redirectUriValue = redirect;
    this.issuedStateValue = state;
    // Open the authorize page as a private Browser (WPE) tab.
    // No Chromium fallback: if webd does not answer, say so
    // honestly instead of silently using the old popup.
    const opened = runCli(
      this.execFn,
      "sevyn web open-tab --private " + q(url),
    );
    const tabId = opened.code === 0 ? parseOpenedTabId(opened.out) : null;
    if (!tabId) {
      this.fail(
        "Could not open the sign-in page — the Falcon engine is not answering. Try again, or set up later.",
      );
      return;
    }
    this.authTabIdValue = tabId;
    this.setState("loading");
    this.schedulePoll();
  }

  /** Direct navigation report for the auth tab. No-ops unless
   *  the flow is waiting AND the report is for the private tab
   *  this flow opened — a code from any other tab is never
   *  captured. */
  onNavigationStateChange(nav: SevynIdNavState): void {
    if (this.flowState !== "loading") return;
    if (!nav.url || !this.authTabIdValue) return;
    if (nav.tabId !== this.authTabIdValue) return;
    if (nav.url.indexOf(this.redirectUriValue) === 0) {
      this.capture(nav.url);
    }
  }

  /** Stop/cancel the flow (unmount or Cancel): cancel the poll
   *  and close the private auth tab so no sign-in page (or its
   *  session) is left behind. A flow that already finished keeps
   *  its state — the caller already read the result. */
  stop(): void {
    this.clearPoll();
    if (this.flowState === "loading") {
      this.closeAuthTab();
      this.setState("idle");
    }
  }

  private closeAuthTab(): void {
    const tabId = this.authTabIdValue;
    this.authTabIdValue = "";
    if (tabId) runCli(this.execFn, "sevyn web close-tab " + q(tabId));
  }

  private schedulePoll(): void {
    if (this.pollTimer !== null) return;
    const self = this;
    this.pollTimer = this.setTimeoutFn(function () {
      self.pollTimer = null;
      self.pollTabs();
    }, this.pollMs);
  }

  private clearPoll(): void {
    if (this.pollTimer !== null) {
      this.clearTimeoutFn(this.pollTimer);
      this.pollTimer = null;
    }
  }

  // Capture signal: poll `sevyn web tabs` and look at the
  // private auth tab ONLY (by the id open-tab returned). A code
  // in any other tab — even a callback-shaped URL — is ignored.
  // Matches on URL presence, not title (the callback page is a
  // connection-refused error page and may carry no title). If
  // webd stops answering, keep waiting (the caller's Cancel is
  // the exit); if the auth tab itself is gone from a successful
  // listing, the user closed it — that is a cancel, said plainly.
  private pollTabs(): void {
    if (this.flowState !== "loading") return;
    const res = runCli(this.execFn, "sevyn web tabs");
    if (res.code === 0) {
      const tabs = parseWebTabs(res.out);
      let found = false;
      for (let i = 0; i < tabs.length; i++) {
        if (tabs[i].id !== this.authTabIdValue) continue;
        found = true;
        if (tabs[i].url.indexOf(this.redirectUriValue) === 0) {
          this.capture(tabs[i].url);
          return;
        }
      }
      if (!found && this.authTabIdValue) {
        this.authTabIdValue = "";
        // Closed after the callback listener completed sign-in
        // is success, not a cancel.
        if (this.finishIfSignedIn()) return;
        this.fail("The sign-in tab was closed. Try again.");
        return;
      }
    }
    if (this.flowState === "loading") this.schedulePoll();
  }

  private capture(url: string): void {
    if (this.flowState !== "loading") return;
    const parsed = parseCallback(url, this.redirectUriValue);
    if (!parsed || "error" in parsed) {
      const code = parsed && "error" in parsed ? parsed.error : "incomplete";
      this.fail(
        code !== "incomplete"
          ? "Sign-in was declined (" + code + "). Try again."
          : "The sign-in reply was incomplete. Try again.",
      );
      return;
    }
    if (parsed.state !== this.issuedStateValue) {
      // A state mismatch is a restart-the-flow error, never a
      // retry-the-same-code error: the code is single-use, and the
      // pending record belongs to the `begin` that issued it.
      this.fail("Sign-in did not match the request that started it. Start again.");
      return;
    }
    if (!validTokenArg(parsed.code) || !validTokenArg(parsed.state)) {
      this.fail("The sign-in reply was malformed. Try again.");
      return;
    }
    this.setState("capturing");
    this.clearPoll();
    // The tab is done: close the private tab (best effort — a
    // close failure must not fail the sign-in; the tab is a dead
    // error page and private, so nothing persists either way).
    this.closeAuthTab();
    const res = runCli(
      this.execFn,
      this.exchangeCmdValue + " " + q(parsed.code) + " " + q(parsed.state),
    );
    if (res.code !== 0) {
      // The loopback callback listener `sevyn id begin` spawns
      // may already have exchanged this single-use code (that is
      // the primary capture path now — the tab-URL poll is the
      // fallback). A second exchange then fails on the spent
      // code / deleted pending record even though the device IS
      // signed in; the status verb tells the truth.
      if (this.finishIfSignedIn()) return;
      this.fail("Sign-in failed — the code was rejected. Try again.");
      return;
    }
    const exchanged = this.parseExchangeFn(res.out);
    if (!exchanged) {
      this.fail("Sign-in failed — the reply was unreadable. Try again.");
      return;
    }
    this.handleValue = exchanged.handle;
    this.verifiedValue = exchanged.verified;
    this.setState("done");
  }

  /** Default Sevyn ID flow only: if the device record already
   *  reads signed-in (the loopback callback listener exchanged
   *  the code), finish as done with that handle. The comms MAS
   *  flow never takes this path — its session is the daemon's,
   *  and a pre-existing Sevyn ID sign-in must not fake it. */
  private finishIfSignedIn(): boolean {
    if (this.exchangeCmdValue !== "sevyn id exchange") return false;
    const res = runCli(this.execFn, "sevyn id status");
    if (res.code !== 0) return false;
    const m = res.out.match(/signed_in=1\s+handle=([^\s]+)\s+verified=([01])/);
    if (!m) return false;
    this.handleValue = m[1];
    this.verifiedValue = m[2] === "1";
    this.clearPoll();
    this.closeAuthTab();
    this.setState("done");
    return true;
  }

  private fail(message: string): void {
    this.errorValue = message;
    this.clearPoll();
    // No leftover sign-in tab on any failure path (declined,
    // mismatch, malformed, exchange rejected).
    this.closeAuthTab();
    this.setState("error");
  }

  private setState(next: SevynIdFlowState): void {
    this.flowState = next;
    if (this.onStateCb) {
      try {
        this.onStateCb(next);
      } catch {
        // A listener must never break the flow.
      }
    }
  }

  private reset(): void {
    this.clearPoll();
    this.authorizeUrlValue = "";
    this.redirectUriValue = "";
    this.issuedStateValue = "";
    this.handleValue = "";
    this.verifiedValue = false;
    this.errorValue = "";
    this.authTabIdValue = "";
  }
}
