// Sevyn ID WebView flow test (PR 2) — mock IdP end-to-end.
//
// Drives the real flow driver (v2/shell/src/sevyn-id-flow.ts,
// bundled with esbuild) against a tiny local mock IdP and the REAL
// compiled `sevyn` binary for the `sevyn id` verbs — the same
// mock-IdP shape as v2/update/test-sevynid.py, plus the WebView
// side: the authorize URL comes from a real `begin`, the IdP
// redirect is followed for real (node http, no redirect-following
// — the 302 Location IS the callback URL), and the browser half
// (tab listing + nav-state event + tab close) is a fake exec, the
// way the renderer test fakes Sevyn.exec.
//
// The mock runs as a CHILD PROCESS (sevyn-id-mock-server.mjs),
// not in this process: the fake exec runs the binary through
// spawnSync, which stalls node's event loop — an in-process mock
// would never answer the token POST while the exchange waits on it
// (the exchange then dies on its read timeout). The child keeps
// serving while the parent blocks; the test steers it through the
// control endpoints between the blocking calls.
//
// What is simulated, honestly: the browser's tab reporting. The
// fake `browser tabs` returns the callback URL with its query the
// way Chromium is expected to (DESIGN.md §2.2) — whether real
// Chromium does is the A2 loopback-capture probe, still owed (needs
// QEMU + a built image; the sandbox has neither). This test proves
// the driver's logic given that tab behavior, plus the real
// begin/exchange/status verbs and the real mock redirect.
//
// The mock never points at auth.sevynid.com and no real account is
// created. The token endpoint runs over plain HTTP here — the TLS
// branch is PR 1's proven coverage (test-sevynid.py: right CA ok,
// wrong CA fails); the driver never sees the token POST, so the
// flow is transport-agnostic.
//
// Run: node v2/shell/test/sevyn-id-flow-test.mjs
//   (from the repo root, after `npm ci` in v2/shell for esbuild,
//   with gcc + libssl-dev + openssl installed)
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHELL_DIR = path.resolve(HERE, "..");
const REPO = path.resolve(SHELL_DIR, "../..");
const SEVYN_C = path.join(REPO, "v2/update/sevyn.c");
const DRIVER_SRC = path.join(SHELL_DIR, "src/sevyn-id-flow.ts");
const ESBUILD = path.join(SHELL_DIR, "node_modules/.bin/esbuild");

const MOCK_HANDLE = "sevynid-test-7f3a@sevynid.com";
const MOCK_CLIENT_ID = "mock-client-123";
const REGISTERED_CLIENT_ID = "402176150371041283";
const CALLBACK = "http://127.0.0.1:8765/callback";

const FAILURES = [];

function check(name, cond, detail = "") {
  if (cond) {
    console.log(`  ok: ${name}`);
  } else {
    console.log(`FAIL: ${name} ${detail}`);
    FAILURES.push(name);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- mock IdP (child process) ---------------------------------------
// The mock server lives in sevyn-id-mock-server.mjs and runs as a
// child process (see the header): the test steers it through
// /__control and reads its state through /__state.
const MOCK_SERVER = path.join(HERE, "sevyn-id-mock-server.mjs");

let mockPort = 0;
let mockChild = null;

function mockRequest(method, pathname, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? "" : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port: mockPort,
        path: pathname,
        method,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
        },
      },
      (res) => {
        let out = "";
        res.on("data", (c) => {
          out += c;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(out || "{}"));
          } catch {
            resolve({});
          }
        });
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

async function startMock() {
  mockChild = spawn(process.execPath, [MOCK_SERVER, "0"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const port = await new Promise((resolve, reject) => {
    let buf = "";
    mockChild.stdout.on("data", (c) => {
      buf += c;
      const m = buf.match(/MOCK_PORT=(\d+)/);
      if (m) resolve(Number(m[1]));
    });
    mockChild.on("error", reject);
    mockChild.on("exit", (code) => reject(new Error("mock server exited: " + code)));
  });
  mockPort = port;
  return port;
}

function stopMock() {
  if (mockChild) {
    mockChild.kill();
    mockChild = null;
  }
}

// Set the mock mode and reset its counters (each case starts clean).
function setMockMode(mode) {
  return mockRequest("POST", "/__control", { mode, reset: true });
}

function getMockState() {
  return mockRequest("GET", "/__state");
}

// --- fake browser ---------------------------------------------------
const browser = {
  tabs: [], // {id, title, url}
  closes: [],
  tabsCalls: 0,
};

function tabsOutput() {
  return (
    browser.tabs.map((t) => `TAB ${t.id}\t${t.title}\t${t.url}`).join("\n") +
    (browser.tabs.length ? "\n" : "")
  );
}

// Split a command line the way the host tokenizer does: double
// quotes group, \" and \\ unescape (order-store.ts q()).
function splitArgv(line) {
  const args = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (
        c === "\\" &&
        i + 1 < line.length &&
        (line[i + 1] === '"' || line[i + 1] === "\\")
      ) {
        cur += line[i + 1];
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        cur += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === " " || c === "\t") {
      if (cur !== "") {
        args.push(cur);
        cur = "";
      }
    } else {
      cur += c;
    }
  }
  if (cur !== "") args.push(cur);
  return args;
}

// --- fake Sevyn.exec ------------------------------------------------
// `sevyn id ...` goes to the real binary (fresh record/pending per
// case); `sevyn browser ...` is the simulated Chromium.
function makeExec(binary, envOverrides, opts = {}) {
  const calls = [];
  const exec = (cmdline) => {
    calls.push(cmdline);
    if (cmdline.startsWith("sevyn id ")) {
      if (opts.failBegin && cmdline.startsWith("sevyn id begin")) {
        return "1\n";
      }
      const args = splitArgv(cmdline.slice("sevyn id ".length));
      const r = spawnSync(binary, ["id", ...args], {
        encoding: "utf8",
        env: { ...process.env, ...envOverrides },
      });
      return `${r.status ?? 1}\n${r.stdout || ""}`;
    }
    if (cmdline === "sevyn browser tabs") {
      browser.tabsCalls += 1;
      return "0\n" + tabsOutput();
    }
    if (cmdline.startsWith("sevyn browser close ")) {
      browser.closes.push(cmdline.slice("sevyn browser close ".length));
      return "0\nclosed\n";
    }
    return "1\nunexpected command: " + cmdline;
  };
  exec.calls = calls;
  return exec;
}

function runSevyn(binary, args, envOverrides) {
  return spawnSync(binary, args, {
    encoding: "utf8",
    env: { ...process.env, ...envOverrides },
  });
}

// Follow the authorize URL for real: the mock 302s to the loopback
// callback, and the Location header IS the URL the browser would
// land on (nothing listens on 8765 — the fetch itself never
// completes, only the redirect is read).
function fetchRedirect(authorizeUrl) {
  return new Promise((resolve, reject) => {
    http
      .get(authorizeUrl, (res) => {
        res.resume();
        resolve(res.headers.location || "");
      })
      .on("error", reject);
  });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-id-flow-"));
  const binary = path.join(tmp, "sevyn");
  const driverOut = path.join(tmp, "sevyn-id-flow.cjs");

  // --- build the driver + the binary -------------------------------
  if (!fs.existsSync(ESBUILD)) {
    check("esbuild present (run `npm ci` in v2/shell first)", false, ESBUILD);
    console.log("FAILURES:", FAILURES);
    return 1;
  }
  const bundled = spawnSync(
    ESBUILD,
    [DRIVER_SRC, "--bundle", "--format=cjs", "--platform=node", "--outfile=" + driverOut],
    { encoding: "utf8" },
  );
  check("driver bundles with esbuild", bundled.status === 0, bundled.stderr);
  if (bundled.status !== 0) {
    console.log("FAILURES:", FAILURES);
    return 1;
  }
  const buildEnv = { ...process.env, TMPDIR: tmp };
  const build = spawnSync(
    "gcc",
    ["-O2", "-Wall", "-Wextra", "-o", binary, SEVYN_C, "-lssl", "-lcrypto", "-lz"],
    { encoding: "utf8", env: buildEnv },
  );
  check("sevyn.c compiles clean", build.status === 0, build.stderr);
  check(
    "sevyn.c compiles warning-free",
    (build.stderr || "").trim() === "",
    build.stderr,
  );
  if (build.status !== 0) {
    console.log("FAILURES:", FAILURES);
    return 1;
  }
  const { SevynIdFlow, parseAuthorizeUrl, parseCallback, parseTabs } = createRequire(
    import.meta.url,
  )(driverOut);

  // --- mock IdP up --------------------------------------------------
  await startMock();
  process.on("exit", () => stopMock());
  const issuer = `http://127.0.0.1:${mockPort}`;

  function caseEnv(caseName) {
    const dir = path.join(tmp, caseName);
    fs.mkdirSync(dir, { recursive: true });
    return {
      SEVYN_ID_RECORD_PATH: path.join(dir, "sevynid.json"),
      SEVYN_ID_PENDING_PATH: path.join(dir, "sevynid-pending"),
      SEVYN_SETTINGS_PATH: path.join(dir, "settings.json"),
      SEVYN_ID_CLIENT_ID: MOCK_CLIENT_ID,
      SEVYN_ID_ISSUER: issuer,
      caseDir: dir,
    };
  }

  // --- pure helpers --------------------------------------------------
  check(
    "parseAuthorizeUrl extracts the URL line",
    parseAuthorizeUrl("0\nauthorize_url=https://x/authorize?a=b\n") ===
      "https://x/authorize?a=b",
  );
  check(
    "parseAuthorizeUrl returns null without the line",
    parseAuthorizeUrl("0\nnope\n") === null,
  );
  check(
    "parseCallback parses code + state",
    JSON.stringify(parseCallback(`${CALLBACK}?code=c1&state=s1`, CALLBACK)) ===
      JSON.stringify({ code: "c1", state: "s1" }),
  );
  check(
    "parseCallback decodes %-escapes",
    parseCallback(`${CALLBACK}?code=hello%2Bworld%2Ftest&state=s1`, CALLBACK).code ===
      "hello+world/test",
  );
  check(
    "parseCallback returns null for other URLs",
    parseCallback("https://auth.sevynid.com/oauth/v2/authorize", CALLBACK) === null,
  );
  check(
    "parseCallback reports IdP errors",
    parseCallback(`${CALLBACK}?error=access_denied&state=s1`, CALLBACK).error ===
      "access_denied",
  );
  check(
    "parseCallback reports an incomplete callback",
    parseCallback(`${CALLBACK}?state=s1`, CALLBACK).error === "incomplete",
  );
  check(
    "parseTabs parses TAB lines",
    parseTabs("TAB abc\tTitle\thttp://x/\nnoise\nTAB d2\t\t" + CALLBACK + "?code=c\n")
      .length === 2,
  );

  // --- 1. create authorize URL ---------------------------------------
  {
    const env = caseEnv("create");
    const exec = makeExec(binary, env);
    const seen = [];
    const flow = new SevynIdFlow({ exec, pollMs: 25, onState: (s) => seen.push(s) });
    flow.start(true);
    check(
      "create: begin called with --create",
      exec.calls[0] === "sevyn id begin --create",
    );
    check("create: state loading", flow.state === "loading", flow.state);
    check(
      "create: transition was loading",
      JSON.stringify(seen) === JSON.stringify(["loading"]),
    );
    const url = flow.authorizeUrl;
    const u = new URL(url);
    check("create: issuer is the mock", url.startsWith(issuer + "/oauth/v2/authorize"));
    check("create: prompt=create", u.searchParams.get("prompt") === "create");
    check(
      "create: client_id is the mock client",
      u.searchParams.get("client_id") === MOCK_CLIENT_ID,
    );
    check("create: response_type=code", u.searchParams.get("response_type") === "code");
    check(
      "create: scope is openid profile email offline_access",
      u.searchParams.get("scope") === "openid profile email offline_access",
    );
    check(
      "create: redirect_uri is the loopback callback",
      u.searchParams.get("redirect_uri") === CALLBACK,
    );
    check("create: state is 22 chars", (u.searchParams.get("state") || "").length === 22);
    check(
      "create: code_challenge is 43 chars S256",
      (u.searchParams.get("code_challenge") || "").length === 43 &&
        u.searchParams.get("code_challenge_method") === "S256",
    );
    flow.stop();
  }

  // --- 2. sign-in authorize URL (no prompt) --------------------------
  {
    const env = caseEnv("signin");
    const exec = makeExec(binary, env);
    const flow = new SevynIdFlow({ exec, pollMs: 25 });
    flow.start(false);
    check("signin: begin called without --create", exec.calls[0] === "sevyn id begin");
    const u = new URL(flow.authorizeUrl);
    check("signin: no prompt param", u.searchParams.get("prompt") === null);
    flow.stop();
  }

  // --- 3. capture via nav-state -> done ------------------------------
  {
    await setMockMode("ok");
    browser.tabs = [];
    browser.closes = [];
    const env = caseEnv("navstate");
    const exec = makeExec(binary, env);
    const seen = [];
    const flow = new SevynIdFlow({ exec, pollMs: 25, onState: (s) => seen.push(s) });
    flow.start(false);
    const location = await fetchRedirect(flow.authorizeUrl);
    check(
      "navstate: mock redirected to the callback",
      location.startsWith(CALLBACK + "?code="),
      location,
    );
    flow.onNavigationStateChange({ url: location, tabId: "tab-7" });
    check("navstate: state done", flow.state === "done", flow.state);
    check(
      "navstate: transitions loading -> capturing -> done",
      JSON.stringify(seen) === JSON.stringify(["loading", "capturing", "done"]),
      JSON.stringify(seen),
    );
    check(
      "navstate: handle is the mock handle",
      flow.handle === MOCK_HANDLE,
      flow.handle,
    );
    check("navstate: verified", flow.verified === true);
    check(
      "navstate: tab closed",
      browser.closes.includes("tab-7"),
      JSON.stringify(browser.closes),
    );
    const mockState = await getMockState();
    check(
      "navstate: exchange called once",
      mockState.tokenCalls === 1,
      String(mockState.tokenCalls),
    );
    const params = mockState.lastTokenParams || {};
    check(
      "navstate: grant_type=authorization_code",
      params.grant_type === "authorization_code",
    );
    check("navstate: code is the mock code", params.code === "mock-code-7f3a");
    check(
      "navstate: redirect_uri is the loopback callback",
      params.redirect_uri === CALLBACK,
    );
    check("navstate: client_id is the mock client", params.client_id === MOCK_CLIENT_ID);
    check(
      "navstate: code_verifier is 43 chars",
      (params.code_verifier || "").length === 43,
    );
    const record = path.join(env.caseDir, "sevynid.json");
    check("navstate: record written", fs.existsSync(record));
    check(
      "navstate: record is 0600",
      (fs.statSync(record).mode & 0o777) === 0o600,
      (fs.statSync(record).mode & 0o777).toString(8),
    );
    const st = runSevyn(binary, ["id", "status"], env);
    check(
      "navstate: status signed in with the handle",
      st.stdout.startsWith(`signed_in=1 handle=${MOCK_HANDLE} verified=1`),
      st.stdout,
    );
    flow.stop();
  }

  // --- 4. capture via tabs poll -> done ------------------------------
  {
    await setMockMode("ok");
    browser.tabs = [];
    browser.closes = [];
    browser.tabsCalls = 0;
    const env = caseEnv("poll");
    const exec = makeExec(binary, env);
    const seen = [];
    const flow = new SevynIdFlow({ exec, pollMs: 25, onState: (s) => seen.push(s) });
    flow.start(false);
    const location = await fetchRedirect(flow.authorizeUrl);
    // Let the poll run against an empty tab list first, then land
    // the navigation: the poll (not a nav event) has to find it.
    // The tab carries no title — the poll matches on URL presence,
    // not title (DESIGN.md §2.2).
    await sleep(60);
    const pollsBefore = browser.tabsCalls;
    browser.tabs = [{ id: "tab-9", title: "", url: location }];
    await sleep(200);
    check("poll: state done", flow.state === "done", flow.state);
    check(
      "poll: the poll ran before the tab landed",
      pollsBefore >= 1,
      String(pollsBefore),
    );
    check(
      "poll: the poll found the tab after it landed",
      browser.tabsCalls > pollsBefore,
      String(browser.tabsCalls),
    );
    check("poll: tab closed", browser.closes.includes("tab-9"));
    const pollState = await getMockState();
    check(
      "poll: exchange called once",
      pollState.tokenCalls === 1,
      String(pollState.tokenCalls),
    );
    check("poll: handle is the mock handle", flow.handle === MOCK_HANDLE);
    const tabsAfter = browser.tabsCalls;
    await sleep(120);
    check(
      "poll: no more polls after done",
      browser.tabsCalls === tabsAfter,
      String(browser.tabsCalls),
    );
    flow.stop();
  }

  // --- 5. state mismatch -> error, no exchange -----------------------
  {
    await setMockMode("ok");
    browser.tabs = [];
    browser.closes = [];
    const env = caseEnv("mismatch");
    const exec = makeExec(binary, env);
    const flow = new SevynIdFlow({ exec, pollMs: 25 });
    flow.start(false);
    const location = await fetchRedirect(flow.authorizeUrl);
    const wrong = location.replace(/state=[^&]+/, "state=AAAAAAAAAAAAAAAAAAAAAA");
    flow.onNavigationStateChange({ url: wrong, tabId: "tab-1" });
    check("mismatch: state error", flow.state === "error", flow.state);
    const mismatchState = await getMockState();
    check(
      "mismatch: no exchange attempted",
      mismatchState.tokenCalls === 0,
      String(mismatchState.tokenCalls),
    );
    check(
      "mismatch: record not written",
      !fs.existsSync(path.join(env.caseDir, "sevynid.json")),
    );
    check(
      "mismatch: error names the restart",
      /Start again/.test(flow.errorMessage),
      flow.errorMessage,
    );
    flow.stop();
  }

  // --- 6. IdP error redirect -> error, no exchange -------------------
  {
    await setMockMode("error_redirect");
    const env = caseEnv("idperror");
    const exec = makeExec(binary, env);
    const flow = new SevynIdFlow({ exec, pollMs: 25 });
    flow.start(false);
    const location = await fetchRedirect(flow.authorizeUrl);
    flow.onNavigationStateChange({ url: location, tabId: "tab-1" });
    check("idperror: state error", flow.state === "error", flow.state);
    const idpErrorState = await getMockState();
    check(
      "idperror: no exchange attempted",
      idpErrorState.tokenCalls === 0,
      String(idpErrorState.tokenCalls),
    );
    check(
      "idperror: error names the decline",
      /declined/.test(flow.errorMessage),
      flow.errorMessage,
    );
    flow.stop();
  }

  // --- 7. begin failure -> error -------------------------------------
  {
    const env = caseEnv("beginfail");
    const exec = makeExec(binary, env, { failBegin: true });
    const flow = new SevynIdFlow({ exec, pollMs: 25 });
    flow.start(false);
    check("beginfail: state error", flow.state === "error", flow.state);
    check("beginfail: no authorize URL", flow.authorizeUrl === "");
    flow.stop();
  }

  // --- 8. exchange failure -> error, no record -----------------------
  {
    await setMockMode("token_400");
    const env = caseEnv("exchangefail");
    const exec = makeExec(binary, env);
    const flow = new SevynIdFlow({ exec, pollMs: 25 });
    flow.start(false);
    const location = await fetchRedirect(flow.authorizeUrl);
    flow.onNavigationStateChange({ url: location, tabId: "tab-1" });
    check("exchangefail: state error", flow.state === "error", flow.state);
    const exchangeState = await getMockState();
    check(
      "exchangefail: exchange was attempted",
      exchangeState.tokenCalls === 1,
      String(exchangeState.tokenCalls),
    );
    check(
      "exchangefail: record not written",
      !fs.existsSync(path.join(env.caseDir, "sevynid.json")),
    );
    const st = runSevyn(binary, ["id", "status"], env);
    check(
      "exchangefail: status still signed out",
      st.stdout.startsWith("signed_in=0"),
      st.stdout,
    );
    flow.stop();
  }

  // --- 9. %-encoded code decodes end to end --------------------------
  {
    await setMockMode("special_code");
    const env = caseEnv("specialcode");
    const exec = makeExec(binary, env);
    const flow = new SevynIdFlow({ exec, pollMs: 25 });
    flow.start(false);
    const location = await fetchRedirect(flow.authorizeUrl);
    flow.onNavigationStateChange({ url: location, tabId: "tab-1" });
    check("specialcode: state done", flow.state === "done", flow.state);
    const specialState = await getMockState();
    const specialParams = specialState.lastTokenParams || {};
    check(
      "specialcode: exchange got the decoded code",
      specialParams.code === "hello+world/test",
      specialParams.code,
    );
    flow.stop();
  }

  // --- 10. compiled-in default client ID ------------------------------
  {
    const env = caseEnv("defaultclient");
    delete env.SEVYN_ID_CLIENT_ID;
    const r = runSevyn(binary, ["id", "begin"], env);
    check("defaultclient: begin exit 0 with no env client", r.status === 0, r.stderr);
    const url = parseAuthorizeUrl(r.stdout);
    check(
      "defaultclient: URL carries the registered client ID",
      url !== null && new URL(url).searchParams.get("client_id") === REGISTERED_CLIENT_ID,
      r.stdout,
    );
    const env2 = caseEnv("overrideclient");
    const r2 = runSevyn(binary, ["id", "begin"], env2);
    check(
      "overrideclient: env still overrides the default",
      parseAuthorizeUrl(r2.stdout) !== null &&
        new URL(parseAuthorizeUrl(r2.stdout)).searchParams.get("client_id") ===
          MOCK_CLIENT_ID,
    );
  }

  // --- 11. stop() cancels the poll ------------------------------------
  {
    await setMockMode("ok");
    browser.tabs = [];
    browser.tabsCalls = 0;
    const env = caseEnv("stop");
    const exec = makeExec(binary, env);
    const flow = new SevynIdFlow({ exec, pollMs: 25 });
    flow.start(false);
    flow.stop();
    check("stop: state idle", flow.state === "idle", flow.state);
    await sleep(120);
    const after = browser.tabsCalls;
    await sleep(120);
    check(
      "stop: no polls after stop",
      browser.tabsCalls === after,
      String(browser.tabsCalls),
    );
  }

  // --- 12. double nav-state captures once ------------------------------
  {
    await setMockMode("ok");
    const env = caseEnv("double");
    const exec = makeExec(binary, env);
    const flow = new SevynIdFlow({ exec, pollMs: 25 });
    flow.start(false);
    const location = await fetchRedirect(flow.authorizeUrl);
    flow.onNavigationStateChange({ url: location, tabId: "tab-1" });
    flow.onNavigationStateChange({ url: location, tabId: "tab-1" });
    check("double: state done", flow.state === "done", flow.state);
    const doubleState = await getMockState();
    check(
      "double: exchange called exactly once",
      doubleState.tokenCalls === 1,
      String(doubleState.tokenCalls),
    );
    flow.stop();
  }

  stopMock();
  if (FAILURES.length) {
    console.log("FAILURES:", FAILURES);
    return 1;
  }
  console.log("ALL SEVYN ID FLOW TESTS PASS");
  return 0;
}

process.exitCode = await main();
