// WebSocket probe bundle: the smallest bundle that proves the host
// `WebSocket` global works from JS. Opens `new WebSocket(...)` to
// the loopback echo server (the probe script,
// v2/rn/host/test-fabric-websocket.sh, substitutes the absolute
// ws:// URL for the __SEVYN_WS_URL__ token before building), sends
// "hello-ws" on open, and renders the socket state as Text — the
// headless ops dump carries the rendered lines, which is the probe's
// gate ("WS: open" + "WS: echo: hello-ws"). The manifest names
// renderer "fabric". The close handshake is proven by the C++ test
// (test-websocket.cc), not here — the probe's job is the JSI-global
// proof: `new WebSocket` resolves, events fire, and a message
// round-trips through the host client.
//
// The socket is created synchronously during the first render, NOT
// in an effect: useLayoutEffect/useEffect never execute in the
// headless Fabric path (the initial mount commits and presents, but
// the commit's layout/passive phase never runs — the 8ed3a9c5 CI run
// shows exactly one present, no socket activity, no JS error, and
// no unmount), so an effect-created socket is never created and the
// probe fails silently. Creating it during render is a deliberate
// probe-only workaround: the render definitely runs (the mount
// presents "WS: start"), and the module-level guard creates exactly
// one socket even across re-renders. The state updates from the
// socket handlers flow through the proven m9 path (event handler ->
// setState -> commit -> present). This does NOT fix the underlying
// effect gap — useEffect/useLayoutEffect still never fire in
// headless Fabric, which also affects the W5 animated probe and
// Tokrah (both use effects); that gap needs its own Fabric-runtime
// investigation.
import * as React from "react";
import { AppRegistry, View, Text } from "react-native";

// #417 probe observability: the host exposes Sevyn.log (JS -> host
// log); console is not wired in this runtime, so probe diagnostics
// go through Sevyn.log. The "WS-LOG" markers are deliberately
// distinct from the gate markers ("WS: open", "WS: echo: hello-ws")
// so the test script's greps only match rendered Text, never a log
// line. If the next CI run shows the host "created" line but no
// WS-LOG lines, the drain never delivered; if it shows WS-LOG
// onopen but no rendered "WS: open", the socket opened but the
// setState never committed (a Fabric-runtime gap, not a socket bug).
declare const Sevyn: { log: (message: string) => void } | undefined;
function wsLog(message: string): void {
  if (typeof Sevyn !== "undefined" && Sevyn.log) {
    Sevyn.log(message);
  }
}

// Module-level singleton: exactly one socket for the probe's life.
// Created on the first render (see the header comment for why not
// in an effect). The handlers close over the stable setLines from
// the first render.
let ws: WebSocket | null = null;

function App(): React.ReactElement {
  const [lines, setLines] = React.useState<string[]>(["WS: start"]);
  if (ws == null) {
    const socket = new WebSocket("__SEVYN_WS_URL__");
    wsLog("WS-LOG created readyState=" + String(socket.readyState));
    socket.onopen = () => {
      wsLog("WS-LOG onopen");
      setLines((prev) => [...prev, "WS: open"]);
      socket.send("hello-ws");
    };
    socket.onmessage = (ev) => {
      wsLog("WS-LOG onmessage " + String(ev.data));
      setLines((prev) => [...prev, "WS: echo: " + String(ev.data)]);
    };
    socket.onerror = (ev) => {
      wsLog("WS-LOG onerror " + String(ev.message || ""));
      setLines((prev) => [...prev, "WS: error: " + String(ev.message || "")]);
    };
    socket.onclose = (ev) => {
      wsLog("WS-LOG onclose " + String(ev.code));
      setLines((prev) => [...prev, "WS: close: " + String(ev.code)]);
    };
    ws = socket;
  }
  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: "#f9fafb" }}>
      {lines.map((line, i) => (
        <Text key={i} style={{ fontSize: 15, color: "#111827" }}>
          {line}
        </Text>
      ))}
    </View>
  );
}

AppRegistry.registerComponent("rn-fabric-websocket", () => App);
