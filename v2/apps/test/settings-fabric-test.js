// SevynOS v2 — Settings Fabric app contract test (S1).
//
// Pins the parts of the Settings RN rebuild that must not drift:
// the manifest (fabric renderer, cli.exec + status.read,
// singleInstance), the 21-pane nav in its 5 groups, the
// `settings.section` deep-link key, the AppRegistry identity, and
// the secret-field coverage — every API-key/password field goes
// through SecretField (eye toggle, masked by default) and no raw
// secureTextEntry input survives in Settings.tsx. The CLI verbs
// are pinned against the reconciler app: every `sevyn ...`
// command string in the Fabric port must exist in the legacy
// Settings.tsx (parity — no invented or renamed verbs).
const fs = require("node:fs");
const path = require("node:path");

const src = path.resolve(__dirname, "..", "src");
const dir = path.join(src, "settings");

function read(p) {
  return fs.readFileSync(p, "utf8");
}
function assert(cond, what) {
  if (!cond) throw new Error("settings fabric: " + what);
}

const manifest = JSON.parse(read(path.join(dir, "manifest.json")));
assert(manifest.id === "settings", "manifest id is settings");
assert(manifest.renderer === "fabric", "manifest renderer is fabric");
assert(manifest.singleInstance === true, "manifest singleInstance");
assert(
  JSON.stringify(manifest.permissions) ===
    JSON.stringify(["cli.exec", "status.read", "gamepad", "location"]),
  "manifest permissions are cli.exec + status.read + gamepad + location",
);
assert(manifest.version === "2.4.0", "manifest version 2.4.0 (location card)");

const index = read(path.join(dir, "index.tsx"));
assert(
  index.includes('AppRegistry.registerComponent("settings"'),
  'index registers "settings"',
);

const settings = read(path.join(dir, "Settings.tsx"));
const secret = read(path.join(dir, "SecretField.tsx"));

// 21 panes, 5 groups, in the reconciler order.
const paneIds = [
  "about",
  "datetime",
  "channel",
  "code",
  "wifi",
  "bluetooth",
  "relay",
  "ai",
  "agent",
  "activity",
  "appearance",
  "displays",
  "power",
  "sound",
  "notifications",
  "privacy",
  "accounts",
  "storage",
  "accessibility",
  "language",
  "keyboard",
];
for (const id of paneIds) {
  assert(settings.includes('id: "' + id + '"'), "nav carries pane " + id);
  assert(settings.includes('case "' + id + '":'), "renderPane handles " + id);
}
for (const group of [
  "General",
  "Network & Internet",
  "AI & Automations",
  "Appearance & Display",
  "System & Hardware",
]) {
  assert(settings.includes('title: "' + group + '"'), "nav group " + group);
}

// Deep-link contract: read the key, validate, clear it.
assert(settings.includes('"settings.section"'), "deep-link key read");
assert(
  settings.includes('Sevyn.setStatus("settings.section", "")'),
  "deep-link key cleared after select",
);

// Secret fields: SecretField is the only secureTextEntry, masked
// by default with a per-field eye; every secret site uses it.
assert(secret.includes("secureTextEntry={!shown}"), "SecretField masks unless shown");
assert(
  secret.includes("React.useState<boolean>(false)"),
  "SecretField shown state defaults to masked",
);
assert(
  !settings.includes("secureTextEntry={true}"),
  "no raw secureTextEntry input in Settings.tsx",
);
for (const label of [
  'label="Wi-Fi password"',
  'label="Relay auth key"',
  'label="Current passcode"',
  'label="New passcode"',
  'label="Confirm passcode"',
  'label="Device passcode"',
]) {
  assert(settings.includes(label), "secret field " + label);
}
assert(
  settings.includes('label={PROVIDER_KEY_INFO[id].label + " API key"}'),
  "provider API key secret fields (Muse/ChatGPT/Gemini)",
);
const secretUses = settings.split("<SecretField").length - 1;
assert(secretUses === 7, "seven SecretField sites, got " + secretUses);

// CLI parity: every sevyn command literal in the port exists in
// the reconciler Settings.tsx — or, for verbs newer than the
// reconciler app (Bluetooth, 2026-12-12), in the CLI's own usage
// text in v2/update/sevyn.c. Either way: no invented verbs.
const legacy = read(path.join(src, "Settings.tsx"));
const cliUsage = read(path.resolve(__dirname, "..", "..", "update", "sevyn.c"));
function sevynCommands(text) {
  const out = new Set();
  for (const m of text.matchAll(/"(sevyn [a-z][^"]*)"/g)) {
    // The verb path: drop trailing interpolated fragments.
    out.add(m[1].replace(/\s+$/, ""));
  }
  return out;
}
for (const cmd of sevynCommands(settings)) {
  assert(
    legacy.includes('"' + cmd) || cliUsage.includes(cmd.split(" ").slice(0, 3).join(" ")),
    "CLI verb at parity: " + cmd,
  );
}

// Software Update pane (2026-12-11): nav label renamed (pane id
// stays "channel"), the update verbs + status keys wired, and the
// state-card copy present. CLI parity above already pins every
// verb string against the reconciler pane.
assert(settings.includes('label: "Software Update"'), "nav label Software Update");
assert(settings.includes('"update.available"'), "update.available key read");
assert(settings.includes('"update.phase"'), "update.phase key read");
for (const copy of [
  "SevynOS is up to date",
  "Check for Updates",
  "Download and Install",
  "Restart Now",
  "Download stalled",
]) {
  assert(settings.includes(copy), "software update copy: " + copy);
}

console.log("settings fabric: manifest, nav, deep-link, secrets, CLI parity ok");

// Accounts pane (gap unit 45): Sevyn ID status + sign-out wired
// through the CLI; no token ever reaches the pane.
assert(settings.includes('label: "Accounts"'), "nav label Accounts");
assert(settings.includes('"sevyn id status"'), "accounts reads sevyn id status");
assert(settings.includes('"sevyn id signout"'), "accounts sign-out verb");

// Accounts sign-in (Sevyn ID persistence): a real Sign In /
// Create Account flow in the pane — begin mints the authorize
// URL, the hosted page opens in a private WPE tab (never
// Chromium), the pane polls that tab for the redirect, closes
// it, and exchanges the code. An expired access token renews
// through `sevyn id refresh` when status says needs_refresh.
for (const verb of [
  '"sevyn id begin"',
  '"sevyn id begin --create"',
  '"sevyn web open-tab --private "',
  '"sevyn web tabs"',
  '"sevyn web close-tab "',
  '"sevyn id exchange "',
  '"sevyn id refresh"',
]) {
  assert(settings.includes(verb), "accounts sign-in verb " + verb);
}
assert(settings.includes('"needs_refresh"'), "accounts reads needs_refresh");
assert(settings.includes('primaryButton("Sign In"'), "accounts Sign In button");
assert(
  settings.includes('secondaryButton("Create Account"'),
  "accounts Create Account button",
);
assert(
  settings.includes('secondaryButton("Cancel Sign-In"'),
  "accounts cancel sign-in button",
);
assert(
  !settings.includes("Sign in during setup or from Messages"),
  "accounts no longer defers sign-in to setup/Messages",
);

// Storage pane (gap unit 47): disk usage through the CLI.
assert(settings.includes('"sevyn storage status"'), "storage reads sevyn storage status");

// Remaining sections (2026-12-12): Accessibility is a real pane
// (six onboarding toggles), Privacy carries its four toggles,
// Language & Region + Keyboard panes exist, Power shows battery.
// No placeholder copy survives.
assert(
  !settings.includes("Accessibility is not available yet"),
  "accessibility placeholder gone",
);
for (const key of [
  "accessibilityScreenReader",
  "accessibilityMagnifier",
  "accessibilityHighContrast",
  "accessibilityStickyKeys",
  "accessibilitySlowKeys",
  "accessibilityBounceKeys",
  "privacyCrashReports",
  "privacyUsageAnalytics",
  "privacyLocationServices",
  "privacyPersonalizedSuggestions",
]) {
  assert(settings.includes('key: "' + key + '"'), "toggle key " + key);
}
for (const label of [
  'label: "Language & Region"',
  'label: "Keyboard"',
  '"Screen Reader"',
  '"Sticky Keys"',
  '"Crash Reports"',
  '"Location Services"',
]) {
  assert(settings.includes(label), "pane copy " + label);
}
assert(
  settings.includes('statusSnapshot["battery"]'),
  "power pane reads battery status key",
);
assert(
  settings.includes('"sevyn settings set " + key'),
  "toggle/choice writes go through sevyn settings set",
);

// Location card (2027-01-01): real sevyn-locationd status/fix/
// manual controls in Privacy; the stale "no location service
// yet" copy must never come back.
for (const verb of [
  '"sevyn location status"',
  '"sevyn location get --app settings"',
  '"sevyn location set-manual "',
  '"sevyn location clear-manual"',
]) {
  assert(settings.includes(verb), "location verb " + verb);
}
assert(settings.includes('"Show My Location"'), "location show-my-location button");
assert(settings.includes('"Set Manual Location"'), "location manual set button");
assert(
  !settings.includes("location service, or suggestion engine yet"),
  "stale no-location-service copy gone",
);
console.log("settings fabric: location card ok");
