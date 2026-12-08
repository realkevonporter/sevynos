#!/usr/bin/env node
// SevynOS v2 — stub `sevyn` CLI for the native-browser smoke test.
//
// Emulates the `sevyn browser` verbs (and the two `settings get`
// reads the browser makes at startup) against a JSON state file, so
// the smoke test proves the browser's CLI driving + adopt flow with
// no Chromium and no real CLI. The state file holds the tabs; the
// "Chromium pid" is a long-lived sleeper the smoke test spawns
// (SEVYN_STUB_CHROMIUM_PID), so the browser's /proc liveness check
// passes the way it does for a real Chromium.
//
// Env: SEVYN_STUB_STATE (tabs JSON), SEVYN_STUB_CALLS (argv log),
// SEVYN_STUB_CHROMIUM_PID (the "chromium" pid for the state file),
// SEVYN_CHROMIUM_STATE (the state-file path the browser reads).
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";

const statePath = process.env.SEVYN_STUB_STATE || "";
const callsPath = process.env.SEVYN_STUB_CALLS || "";
const chromiumPid = process.env.SEVYN_STUB_CHROMIUM_PID || "4242";
const chromiumState = process.env.SEVYN_CHROMIUM_STATE || "";

function load() {
  try {
    return JSON.parse(readFileSync(statePath, "utf8"));
  } catch {
    return { tabs: [], active: null, next: 1 };
  }
}

function save(state) {
  writeFileSync(statePath, JSON.stringify(state));
}

function logCall() {
  if (callsPath) {
    appendFileSync(callsPath, process.argv.slice(2).join(" ") + "\n");
  }
}

function titleFor(url) {
  if (!url || url === "about:blank" || url === "chrome://newtab/") {
    return "";
  }
  const host = url
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split("/")[0];
  const first = host.split(".")[0];
  return first.charAt(0).toUpperCase() + first.slice(1);
}

function writeChromiumState() {
  if (chromiumState) {
    writeFileSync(chromiumState, `pid=${chromiumPid}\ngpu=yes\n`);
  }
}

function tabLine(t) {
  return `TAB ${t.id}\t${t.title}\t${t.url}`;
}

const [, , ...args] = process.argv;
logCall();

if (args[0] === "settings" && args[1] === "get" && args[2] === "mode") {
  console.log("mode: dark");
  process.exit(0);
}
if (args[0] === "settings" && args[1] === "get" && args[2] === "accent") {
  console.log("accent: violet");
  process.exit(0);
}
if (args[0] !== "browser") {
  console.error(`stub: unknown command ${args.join(" ")}`);
  process.exit(1);
}

const verb = args[1];
const state = load();

if (verb === "tabs") {
  for (const t of state.tabs) {
    console.log(tabLine(t));
  }
  process.exit(0);
}

if (verb === "status") {
  if (state.tabs.length === 0) {
    console.log("running: no");
    console.log("embedded: no");
    process.exit(1);
  }
  console.log("running: yes");
  console.log("cdp: yes");
  console.log(`tabs: ${state.tabs.length}`);
  console.log("version: Stub/1.0");
  console.log("gpu: yes");
  console.log("embedded: no");
  process.exit(0);
}

if (verb === "open") {
  const url = args[2] || "about:blank";
  let tab = state.tabs.find((t) => t.id === state.active);
  if (!tab) {
    tab = { id: `tab${state.next++}`, title: "", url: "about:blank" };
    state.tabs.push(tab);
    state.active = tab.id;
  }
  tab.url = url;
  tab.title = titleFor(url);
  save(state);
  writeChromiumState();
  console.log(`opened: ${url}`);
  console.log(`tab: ${tab.id}\t${tab.title}\t${tab.url}`);
  process.exit(0);
}

if (verb === "open-tab") {
  const url = args[2] || "about:blank";
  const tab = { id: `tab${state.next++}`, title: titleFor(url), url };
  state.tabs.push(tab);
  state.active = tab.id;
  save(state);
  writeChromiumState();
  console.log(`opened: ${url}`);
  console.log(`tab: ${tab.id}\t${tab.title}\t${tab.url}`);
  process.exit(0);
}

if (verb === "activate") {
  const tab = state.tabs.find((t) => t.id === args[2]);
  if (!tab) {
    console.error(`error: no such tab ${args[2]}`);
    process.exit(1);
  }
  state.active = tab.id;
  save(state);
  writeChromiumState();
  console.log(`activated: ${tab.id}`);
  process.exit(0);
}

if (verb === "close") {
  const idx = state.tabs.findIndex((t) => t.id === args[2]);
  if (idx < 0) {
    console.error(`error: no such tab ${args[2]}`);
    process.exit(1);
  }
  state.tabs.splice(idx, 1);
  if (state.active === args[2]) {
    state.active = state.tabs.length > 0 ? state.tabs[0].id : null;
  }
  save(state);
  console.log(`closed: ${args[2]}`);
  process.exit(0);
}

if (verb === "quit") {
  save({ tabs: [], active: null, next: state.next });
  try {
    unlinkSync(chromiumState);
  } catch {}
  console.log("quit: ok");
  process.exit(0);
}

console.error(`stub: unknown browser verb ${verb}`);
process.exit(1);
