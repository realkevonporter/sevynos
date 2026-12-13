// SevynOS — expo-web-browser over the Sevyn Browser app (W7 Wave E).
// openBrowserAsync really opens the URL (`sevyn browser open`);
// there is no in-app auth-session surface, so auth sessions report
// dismiss honestly rather than faking a redirect result.
"use strict";

function hostExec(cmd) {
  if (typeof Sevyn !== "undefined" && Sevyn && typeof Sevyn.execAsync === "function")
    return Sevyn.execAsync(cmd);
  if (typeof Sevyn !== "undefined" && Sevyn && typeof Sevyn.exec === "function")
    return Promise.resolve(Sevyn.exec(cmd));
  return Promise.resolve(null);
}
function quote(s) {
  return (
    '"' +
    String(s)
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\$/g, "\\$")
      .replace(/`/g, "\\`") +
    '"'
  );
}
function execOk(raw) {
  return typeof raw === "string" && !/^ERR/.test(raw) && !/^[1-9][0-9]*\n/.test(raw);
}

async function open(url) {
  if (!/^https?:\/\//i.test(String(url))) return { type: "dismiss" };
  const raw = await hostExec("sevyn browser open " + quote(url));
  return { type: raw !== null && execOk(raw) ? "opened" : "dismiss" };
}
module.exports = {
  openBrowserAsync: open,
  openAuthSessionAsync: () => Promise.resolve({ type: "dismiss" }),
  dismissBrowser: () => Promise.resolve(),
  warmUpAsync: () => Promise.resolve(),
  coolDownAsync: () => Promise.resolve(),
  mayInitWithUrlAsync: () => Promise.resolve(),
  maybeCompleteAuthSession: () => Promise.resolve(null),
};
