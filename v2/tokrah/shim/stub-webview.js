// SevynOS W7 — react-native-webview, SevynOS-side over
// SevynWebView (WPE WebKit texture) + `sevyn web …` CLI control
// plane (same contract as the Browser app's webd.ts).
// Supports source {uri} / {html} (data URL), onLoadStart/onLoad/
// onLoadEnd/onNavigationStateChange/onError, ref goBack/
// goForward/reload/stopLoading/injectJavaScript (no JS-eval verb
// in webd — honest no-op returning false via onError-free path),
// postMessage (no bridge verb — no-op). Without Sevyn.execAsync
// (reconciler/tests) renders an empty surface and fires onError.
const React = require("react");
const RN = require("react-native");
const { View } = RN;

let NativeWebView = null;
try {
  const Registry = require("react-native/Libraries/NativeComponent/NativeComponentRegistry");
  NativeWebView = Registry.get("SevynWebView", () => ({
    uiViewClassName: "SevynWebView",
    validAttributes: { tabId: true, zoom: true },
    directEventTypes: {},
  }));
} catch (e) {
  NativeWebView = null;
}

function quoteArg(value) {
  return '"' + String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}
async function verb(args) {
  const Sevyn = globalThis.Sevyn;
  if (!Sevyn || typeof Sevyn.execAsync !== "function") {
    throw new Error("sevyn web unavailable (no cli.exec)");
  }
  const raw = await Sevyn.execAsync("sevyn web " + args.map(quoteArg).join(" "));
  const nl = raw.indexOf("\n");
  if (nl < 0) throw new Error("bad reply from sevyn web");
  const code = parseInt(raw.slice(0, nl), 10);
  let data = null;
  try {
    data = JSON.parse(raw.slice(nl + 1));
  } catch (e) {
    data = null;
  }
  if (code !== 0)
    throw new Error((data && data.error) || "sevyn web " + args[0] + " failed");
  return data;
}

function sourceUrl(source) {
  if (!source) return "about:blank";
  if (source.uri) return source.uri;
  if (source.html != null) {
    return "data:text/html;charset=utf-8," + encodeURIComponent(source.html);
  }
  return "about:blank";
}

const WebView = React.forwardRef(function WebView(props, ref) {
  const [tabId, setTabId] = React.useState(null);
  const tabRef = React.useRef(null);
  const stateRef = React.useRef({
    url: sourceUrl(props.source),
    title: "",
    loading: true,
    canGoBack: false,
    canGoForward: false,
  });
  const propsRef = React.useRef(props);
  propsRef.current = props;

  const fire = (name, extra) => {
    const fn = propsRef.current[name];
    if (typeof fn === "function") {
      fn({ nativeEvent: Object.assign({}, stateRef.current, extra || {}) });
    }
  };
  const applyTab = (tab) => {
    if (!tab) return;
    const prev = stateRef.current;
    stateRef.current = {
      url: tab.url || prev.url,
      title: tab.title || "",
      loading: tab.loading === true,
      canGoBack: tab.canGoBack === true,
      canGoForward: tab.canGoForward === true,
    };
    fire("onNavigationStateChange");
    if (prev.loading && !stateRef.current.loading) {
      fire("onLoad");
      fire("onLoadEnd");
    }
  };

  React.useEffect(() => {
    let live = true;
    const url = sourceUrl(propsRef.current.source);
    fire("onLoadStart");
    verb(["open-tab", url])
      .then((data) => {
        if (!live) return;
        const tab = data && data.tab;
        if (tab && tab.id) {
          tabRef.current = tab.id;
          setTabId(tab.id);
          applyTab(tab);
        }
      })
      .catch((e) => {
        if (live)
          fire("onError", { description: String((e && e.message) || e), code: -1 });
      });
    const poll = setInterval(() => {
      if (!tabRef.current) return;
      verb(["tabs"])
        .then((data) => {
          if (!live || !data || !Array.isArray(data.tabs)) return;
          const tab = data.tabs.find((t) => t.id === tabRef.current);
          if (tab) applyTab(tab);
        })
        .catch(() => {});
    }, 1000);
    return () => {
      live = false;
      clearInterval(poll);
      if (tabRef.current) verb(["close-tab", tabRef.current]).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // source.uri changes navigate the existing tab.
  const uri = props.source && props.source.uri;
  const firstUri = React.useRef(uri);
  React.useEffect(() => {
    if (uri && uri !== firstUri.current && tabRef.current) {
      firstUri.current = uri;
      fire("onLoadStart");
      verb(["navigate", tabRef.current, uri])
        .then((d) => applyTab(d && d.tab))
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uri]);

  const tabVerb = (name) => () => {
    if (!tabRef.current) return;
    verb([name, tabRef.current])
      .then((d) => applyTab(d && d.tab))
      .catch(() => {});
  };
  React.useImperativeHandle(ref, () => ({
    goBack: tabVerb("back"),
    goForward: tabVerb("forward"),
    reload: tabVerb("reload"),
    stopLoading: tabVerb("stop"),
    injectJavaScript: () => false, // no eval verb in webd yet
    postMessage: () => false,
    requestFocus: () => {},
  }));

  if (NativeWebView && tabId) {
    return React.createElement(NativeWebView, {
      style: props.style || { flex: 1 },
      tabId,
      zoom: 1,
    });
  }
  return React.createElement(View, { style: props.style || { flex: 1 } }, props.children);
});

module.exports = { WebView, default: WebView };
Object.defineProperty(module.exports, "__esModule", { value: true });
