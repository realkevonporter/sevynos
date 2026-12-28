// SevynOS — expo-web-browser over the Sevyn Browser app (W7 Wave E).
// openBrowserAsync really opens the URL (`sevyn browser open`);
// auth sessions open in Browser and resolve success on the real
// deep-link redirect, dismiss on timeout — never a faked redirect.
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
  openAuthSessionAsync: async (url, redirectUrl) => {
    const opened = await open(url);
    if (opened.type !== "opened" || !redirectUrl) return { type: "dismiss" };
    return new Promise((resolve) => {
      let done = false; const finish = (r) => { if (!done) { done = true; try { sub && sub.remove(); } catch {} resolve(r); } };
      let sub = null;
      try { const Linking = require("./stub-expo-linking.js"); sub = Linking.addEventListener("url", (e) => { if (e && e.url && String(e.url).startsWith(String(redirectUrl))) finish({ type: "success", url: e.url }); }); } catch {}
      setTimeout(() => finish({ type: "dismiss" }), 5 * 60 * 1000);
    });
  },
  dismissBrowser: () => Promise.resolve(),
  warmUpAsync: () => Promise.resolve(),
  coolDownAsync: () => Promise.resolve(),
  mayInitWithUrlAsync: () => Promise.resolve(),
  maybeCompleteAuthSession: () => Promise.resolve(null),
};
