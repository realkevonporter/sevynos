const React = require("react");
const { View, Text, Pressable } = require("react-native");
// SevynOS — react-native-toast-message, real JS implementation (S1
// fake-success purge, 2026-12-18). The old stub rendered null and
// dropped every Toast.show(), so all Tokrah feedback was invisible.
// This is a visible overlay queue: success/error/info styling,
// top/bottom position, auto-dismiss after visibilityTime, onPress /
// onShow / onHide callbacks, and a custom `config` renderer per type
// when the app supplies one. Mount <Toast /> once at the root (the
// library's contract); show() before mount queues and displays on
// mount instead of being lost.
("use strict");

const COLORS = {
  success: "#1a7f37",
  error: "#b42318",
  info: "#175cd3",
};
let queue = [];
let current = null;
let timer = null;
const listeners = new Set();

function notify() {
  listeners.forEach((fn) => {
    try {
      fn(current);
    } catch {}
  });
}
function clearTimer() {
  if (timer) clearTimeout(timer);
  timer = null;
}
function advance() {
  clearTimer();
  const done = current;
  current = queue.length ? queue.shift() : null;
  if (done && typeof done.onHide === "function") {
    try {
      done.onHide();
    } catch {}
  }
  if (current) arm(current);
  notify();
}
function arm(toast) {
  clearTimer();
  if (typeof toast.onShow === "function") {
    try {
      toast.onShow();
    } catch {}
  }
  if (toast.autoHide !== false) {
    const ms =
      typeof toast.visibilityTime === "number" && toast.visibilityTime > 0
        ? toast.visibilityTime
        : 4000;
    timer = setTimeout(advance, ms);
    if (timer && timer.unref) timer.unref();
  }
}
function show(options) {
  const toast = Object.assign({ type: "info", position: "top" }, options || {});
  if (current) {
    queue.push(toast);
    return;
  }
  current = toast;
  arm(current);
  notify();
}
function hide() {
  if (current) advance();
}

function Toast(props) {
  const [, setTick] = React.useState(0);
  React.useEffect(() => {
    const fn = () => setTick((t) => t + 1);
    listeners.add(fn);
    return () => listeners.delete(fn);
  }, []);
  const toast = current;
  if (!toast) return null;
  const config = (props && props.config) || {};
  const custom = config[toast.type];
  if (typeof custom === "function") {
    return React.createElement(
      View,
      { style: overlayStyle(toast), pointerEvents: "box-none" },
      custom(toast),
    );
  }
  const backgroundColor = COLORS[toast.type] || COLORS.info;
  return React.createElement(
    View,
    { style: overlayStyle(toast), pointerEvents: "box-none" },
    React.createElement(
      Pressable,
      {
        testID: "sevyn-toast",
        accessibilityRole: "alert",
        onPress: () => {
          if (typeof toast.onPress === "function") toast.onPress();
        },
        style: {
          backgroundColor,
          borderRadius: 12,
          paddingVertical: 12,
          paddingHorizontal: 16,
          marginHorizontal: 16,
          shadowColor: "#000",
          shadowOpacity: 0.25,
          shadowRadius: 8,
          elevation: 6,
        },
      },
      toast.text1
        ? React.createElement(
            Text,
            { style: { color: "#fff", fontSize: 15, fontWeight: "700" } },
            String(toast.text1),
          )
        : null,
      toast.text2
        ? React.createElement(
            Text,
            { style: { color: "#fff", fontSize: 13, marginTop: 2 } },
            String(toast.text2),
          )
        : null,
    ),
  );
}
function overlayStyle(toast) {
  const top = toast.position !== "bottom";
  return {
    position: "absolute",
    left: 0,
    right: 0,
    zIndex: 9999,
    elevation: 9999,
    alignItems: "stretch",
    top: top ? (typeof toast.topOffset === "number" ? toast.topOffset : 40) : undefined,
    bottom: top
      ? undefined
      : typeof toast.bottomOffset === "number"
        ? toast.bottomOffset
        : 40,
  };
}
Toast.show = show;
Toast.hide = hide;

function baseToast(type) {
  return function SevynBaseToast(props) {
    return Toast({
      config: {
        [type]: () =>
          React.createElement(
            View,
            {
              style: {
                backgroundColor: COLORS[type] || COLORS.info,
                borderRadius: 12,
                padding: 12,
                marginHorizontal: 16,
              },
            },
            props && props.text1
              ? React.createElement(
                  Text,
                  { style: { color: "#fff", fontWeight: "700" } },
                  String(props.text1),
                )
              : null,
            props && props.text2
              ? React.createElement(
                  Text,
                  { style: { color: "#fff" } },
                  String(props.text2),
                )
              : null,
          ),
      },
    });
  };
}

module.exports = {
  default: Toast,
  Toast,
  BaseToast: baseToast("info"),
  ErrorToast: baseToast("error"),
  InfoToast: baseToast("info"),
  SuccessToast: baseToast("success"),
};

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the stub as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
