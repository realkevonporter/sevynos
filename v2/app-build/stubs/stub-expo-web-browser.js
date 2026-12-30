// SevynOS — expo-web-browser over the Sevyn Browser app (W7 Wave E).
// openBrowserAsync really opens the URL (`sevyn browser open`) and
// rejects loud when it cannot (invalid URL, no host, host failure) —
// it never reports a fake user "dismiss". Browser presentation
// options the Browser app does not honor warn loud per option.
// dismissBrowser/warmUp/coolDown/mayInitWithUrl have no in-app
// browser instance to act on (the URL opens in the Browser app), so
// they warn loud instead of silently resolving. Auth sessions open
// in Browser and resolve success on the real deep-link redirect,
// dismiss on timeout — never a faked redirect.
"use strict";
const { rejectUnsupported, warnUnsupported } = require("./unsupported.js");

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
function warnOptions(options, surface) {
  for (const key of Object.keys(options || {})) {
    if (options[key] === undefined) continue;
    warnUnsupported(
      "expo-web-browser " +
        surface +
        " option " +
        key +
        " (the SevynOS Browser app does not honor it; ignored)",
    );
  }
}

async function open(url, options) {
  if (!/^https?:\/\//i.test(String(url || "")))
    throw new Error(
      "expo-web-browser: only http(s) URLs can be opened, got: " + String(url),
    );
  warnOptions(options, "openBrowserAsync");
  const raw = await hostExec("sevyn browser open " + quote(url));
  if (raw === null)
    return rejectUnsupported(
      "expo-web-browser.openBrowserAsync() (no SevynOS host to open the Browser app)",
    );
  if (!execOk(raw))
    throw new Error(
      "expo-web-browser: Browser app failed to open URL: " + String(raw).slice(0, 160),
    );
  return { type: "opened" };
}
module.exports = {
  openBrowserAsync: open,
  openAuthSessionAsync: async (url, redirectUrl, options) => {
    if (!redirectUrl)
      throw new Error(
        "expo-web-browser.openAuthSessionAsync needs a redirectUrl to watch for",
      );
    warnOptions(options, "openAuthSessionAsync");
    const opened = await open(url);
    if (opened.type !== "opened") return { type: "dismiss" };
    return new Promise((resolve) => {
      let done = false;
      const finish = (r) => {
        if (!done) {
          done = true;
          try {
            sub && sub.remove();
          } catch {}
          resolve(r);
        }
      };
      let sub = null;
      try {
        const Linking = require("./stub-expo-linking.js");
        sub = Linking.addEventListener("url", (e) => {
          if (e && e.url && String(e.url).startsWith(String(redirectUrl)))
            finish({ type: "success", url: e.url });
        });
      } catch {}
      const timer = setTimeout(() => finish({ type: "dismiss" }), 5 * 60 * 1000);
      if (timer.unref) timer.unref();
    });
  },
  dismissBrowser: () => {
    warnUnsupported(
      "expo-web-browser.dismissBrowser() (the page lives in the Browser app; there is no in-app browser to dismiss)",
    );
  },
  dismissAuthSession: () => {
    warnUnsupported(
      "expo-web-browser.dismissAuthSession() (the auth page lives in the Browser app; there is no in-app session to dismiss)",
    );
  },
  warmUpAsync: async () => {
    warnUnsupported(
      "expo-web-browser.warmUpAsync() (no custom-tab service to warm up on SevynOS; nothing was warmed)",
    );
  },
  coolDownAsync: async () => {
    warnUnsupported(
      "expo-web-browser.coolDownAsync() (no custom-tab service to cool down on SevynOS; nothing was cooled)",
    );
  },
  mayInitWithUrlAsync: async () => {
    warnUnsupported(
      "expo-web-browser.mayInitWithUrlAsync() (no custom-tab prefetch on SevynOS; nothing was prefetched)",
    );
  },
  getCustomTabsSupportingBrowsersAsync: async () => {
    warnUnsupported(
      "expo-web-browser.getCustomTabsSupportingBrowsersAsync() (no custom tabs on SevynOS; returns no browsers)",
    );
    return {
      defaultBrowserPackage: null,
      preferredBrowserPackage: null,
      browserPackages: [],
      servicePackages: [],
    };
  },
  maybeCompleteAuthSession: () => {
    warnUnsupported(
      "expo-web-browser.maybeCompleteAuthSession() (no pending in-app auth session to complete; redirects arrive via the deep-link listener)",
    );
    return {
      type: "failed",
      message: "No pending auth session on SevynOS",
    };
  },
};
