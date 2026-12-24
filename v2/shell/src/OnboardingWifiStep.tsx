// SevynOS v2 — onboarding Wi-Fi step (OB-5).
//
// SPEC.md §5, real implementation: a live scan + connect through
// the `sevyn net wifi` verbs (scan/status/connect), reusing the
// top-bar Wi-Fi menu's parsers (wifi-menu.ts) and its connect
// shape (Shell.tsx connectWifiFromMenu). The mockup's 5 sample
// networks and 900ms simulated connect are NOT real and do not
// ship: every row here comes from `sevyn net wifi scan`, and a
// tap runs the real connect (up to ~30 s association + DHCP).
//
// Automatic scanning (Kevon 2026-12-15): while the list (or the
// Connected view) is on screen it re-scans on the wifi-menu.ts
// cadence, so a network that comes into range appears with no
// Rescan tap; the refresh is silent (no "Scanning…" churn), is
// skipped while a password is typed or a connect is in flight,
// and a busy/deferred scan keeps the shown list and backs off.
//
// Flow: on mount, `wifi status` first — already associated (a
// resumed or pre-connected device) lands straight on Connected;
// radio off offers Turn Wi-Fi On; no interface (QEMU) is
// Unavailable. Otherwise a scan lists real networks, strongest
// first. Tap an open network to connect at once; a saved secured
// network retries its stored credentials first (a stale PSK falls
// through to the password field); an unsaved secured network asks
// for its password inline (the WifiPasswordDialog shape — secure
// TextInput, Connect disabled until a password is typed, the
// CLI's final error line shown on failure — but inline in the
// panel, not a Dialog shell). The password is never stored in
// state past the connect call.
//
// Continue is gated by the machine (StepDef.canContinue): the
// footer Continue stays disabled until state.wifi holds a
// network name. The skip pill ("Continue without Wi-Fi") is
// always present: skipping while not connected records "Offline"
// (D2), skipping while connected keeps the network (Kevon
// 2026-12-08 — the SSID stays state.wifi, Ready shows it).
// No new settings key: Wi-Fi state lives in the network stack,
// not settings — the setup-time choice is state.wifi, and a
// resume re-reads the live status.
//
// No spinner component exists in the host (no ActivityIndicator),
// so the connecting state is text — "Connecting to <name>…" —
// the password dialog's "Connecting…" label pattern. The scan
// and connect run off-thread (Sevyn.execAsync): a scan sleeps
// ~3 s and a connect up to ~30 s in sevyn.c, which would freeze
// the panel on the sync exec path.

import * as React from "react";
import { View, Text, Pressable, TextInput } from "./host";
import { accentFill, resolveAccent, type ThemeMode } from "./theme";
import {
  WIFI_AUTOSCAN_INTERVAL_MS,
  mergeWifiNetworks,
  parseWifiScan,
  parseWifiSaved,
  parseWifiStatus,
  parseWifiCaptive,
  execResult,
  wifiConnectError,
  q,
  wifiAutoscanDelayMs,
  wifiNetworkShortcut,
  wifiNetworksChanged,
  wifiStateIsConnecting,
  type WifiMenuNetwork,
} from "./wifi-menu";
import type { StepProps } from "./Onboarding";

const STRINGS = {
  wifiTitle: "Wi-Fi",
  wifiBody:
    "Choose a network to get updates and sign in to Sevyn ID. " +
    "No network? Setup still works offline.",
  scanning: "Scanning for networks…",
  noNetworks: "No networks found.",
  rescan: "Rescan",
  wifiOff: "Wi-Fi is off.",
  turnOn: "Turn Wi-Fi On",
  turnOnFailed: "Could not turn Wi-Fi on.",
  unavailable: "Wi-Fi isn't available on this device. Setup still works offline.",
  joinTitle: "Join ",
  passwordPlaceholder: "Password",
  connect: "Connect",
  cancel: "Cancel",
  connecting: "Connecting to ",
  connected: "Connected to ",
  connectFailed: "Could not connect.",
  skip: "Continue without Wi-Fi",
  usernamePlaceholder: "Username",
  enterpriseBody: "Enter your username and password for this network.",
  captiveNote:
    "Sign-in required — this network needs you to sign in before internet works.",
  captiveSignIn: "Sign in",
};

// Panel tokens mirroring Onboarding.tsx (the frame owns its own
// copies; this file keeps its own so there is no value import
// cycle back into the machine).
const TITLE_COLOR: Record<ThemeMode, string> = {
  dark: "#ffffff",
  light: "#111827",
};
const SUB_COLOR: Record<ThemeMode, string> = {
  dark: "#9ca3af",
  light: "#4b5563",
};
const ROW_DIVIDER: Record<ThemeMode, string> = {
  dark: "#ffffff14",
  light: "#00000014",
};
const BUTTON_HEIGHT = 44;
const SKIP_BUTTON_BG = "#374151";
// The disabled Connect button (password phase) is a different
// grey from the skip pill — the QEMU check locates the skip pill
// by the exact #374151 fill (see Onboarding.tsx).
const DISABLED_BUTTON_BG = "#4b5563";
const ERROR_TEXT = "#f87171";
const CONNECTED_GREEN = "#34c759";
// The password field fill: the shell's sunken surface (the
// WifiPasswordDialog fill), dark first.
const INPUT_BG: Record<ThemeMode, string> = {
  dark: "#1f2937",
  light: "#e5e7eb",
};

// The step's phases. "loading" covers the first status read and
// every rescan; "connecting" covers one connect attempt.
type WifiPhase =
  "loading" | "list" | "password" | "connecting" | "connected" | "off" | "unavailable";

export function WifiStep(props: StepProps): React.ReactElement {
  const [phase, setPhase] = React.useState<WifiPhase>("loading");
  const [networks, setNetworks] = React.useState<WifiMenuNetwork[]>([]);
  const [selected, setSelected] = React.useState<WifiMenuNetwork | null>(null);
  const [password, setPassword] = React.useState("");
  const [username, setUsername] = React.useState("");
  const [eap, setEap] = React.useState<"peap" | "ttls">("peap");
  const [captivePortal, setCaptivePortal] = React.useState<string | null>(null);
  const [error, setError] = React.useState("");
  const [connectedSsid, setConnectedSsid] = React.useState<string | null>(null);
  const [connectingSsid, setConnectingSsid] = React.useState("");
  // Alive guard: the scan/connect promises outlive the step when
  // the user backs out mid-flight — never setState into an
  // unmounted step.
  const alive = React.useRef(true);
  // Mirrors for the auto-refresh timer, which must never act on a
  // stale phase/list picture from the render that armed it.
  const phaseRef = React.useRef(phase);
  phaseRef.current = phase;
  const networksRef = React.useRef(networks);
  networksRef.current = networks;
  const connectedSsidRef = React.useRef(connectedSsid);
  connectedSsidRef.current = connectedSsid;
  React.useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Status first, then a scan. A connected device lands on
  // Connected with its list underneath (so the user can switch);
  // a failed status is Unavailable, never a spinner loop.
  const load = async (): Promise<void> => {
    if (!alive.current) return;
    setPhase("loading");
    setError("");
    const statusRaw = await Sevyn.execAsync("sevyn net wifi status");
    if (!alive.current) return;
    if (execResult(statusRaw).code !== 0) {
      setPhase("unavailable");
      return;
    }
    const status = parseWifiStatus(statusRaw);
    if (!status.radioOn) {
      setPhase("off");
      return;
    }
    const current = status.currentSsid;
    if (current) {
      props.setState({ wifi: current });
      setConnectedSsid(current);
      setCaptivePortal(status.captive === "yes" ? status.portal : null);
    }
    const [scanRaw, savedRaw] = await Promise.all([
      Sevyn.execAsync("sevyn net wifi scan"),
      Sevyn.execAsync("sevyn net wifi saved"),
    ]);
    if (!alive.current) return;
    if (execResult(scanRaw).code === 0) {
      const saved = parseWifiSaved(savedRaw);
      const marked = parseWifiScan(scanRaw).map((n) => ({
        ...n,
        saved: saved.indexOf(n.ssid) >= 0,
      }));
      const merged = mergeWifiNetworks(networksRef.current, marked);
      networksRef.current = merged;
      setNetworks(merged);
    }
    setPhase(current ? "connected" : "list");
  };

  // Mount only: the step re-reads live status on every entry
  // (Back into it included), so a resume re-proves the connection
  // instead of trusting the session state. `load` is carried in a
  // ref (the InCallDialog shape) so the effect stays mount-only
  // without an exhaustive-deps escape.
  const loadRef = React.useRef(load);
  loadRef.current = load;
  React.useEffect(() => {
    void loadRef.current();
  }, []);

  // One silent automatic refresh: status first (never scan into
  // an active connect — the CLI gate is the backstop), then scan
  // + saved, merged into the shown list without reshuffling it.
  // Returns whether a fresh list landed, for the backoff. A
  // connection gained on its own (a saved network auto-joining)
  // moves the step to Connected, the same landing load() makes.
  const refreshNetworks = async (): Promise<boolean> => {
    if (!alive.current) return false;
    const statusRaw = await Sevyn.execAsync("sevyn net wifi status");
    if (!alive.current || execResult(statusRaw).code !== 0) return false;
    const status = parseWifiStatus(statusRaw);
    if (!status.radioOn || wifiStateIsConnecting(status.state)) return false;
    const [scanRaw, savedRaw] = await Promise.all([
      Sevyn.execAsync("sevyn net wifi scan"),
      Sevyn.execAsync("sevyn net wifi saved"),
    ]);
    if (!alive.current || execResult(scanRaw).code !== 0) return false;
    const saved = parseWifiSaved(savedRaw);
    const marked = parseWifiScan(scanRaw).map((n) => ({
      ...n,
      saved: saved.indexOf(n.ssid) >= 0,
    }));
    const merged = mergeWifiNetworks(networksRef.current, marked);
    if (wifiNetworksChanged(networksRef.current, merged, true)) {
      setNetworks(merged);
    }
    networksRef.current = merged;
    if (status.currentSsid && status.currentSsid !== connectedSsidRef.current) {
      props.setState({ wifi: status.currentSsid });
      setConnectedSsid(status.currentSsid);
      if (phaseRef.current === "list") setPhase("connected");
    }
    return true;
  };
  const refreshRef = React.useRef(refreshNetworks);
  refreshRef.current = refreshNetworks;

  // The auto-refresh timer: first tick one interval after mount
  // (load() already scanned), then the wifi-menu.ts cadence with
  // backoff on busy/deferred/failed scans. Only the list and
  // Connected phases refresh — never while loading, typing a
  // password, or connecting. Self-rescheduling setTimeout (no
  // setInterval in this runtime), unref'd where offered so test
  // processes are not held open.
  React.useEffect(() => {
    let stopped = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number): void => {
      timer = setTimeout(() => void tick(), ms);
      if (typeof timer === "object" && timer !== null && "unref" in timer) {
        (timer as { unref: () => void }).unref();
      }
    };
    const tick = async (): Promise<void> => {
      if (stopped || !alive.current) return;
      if (phaseRef.current !== "list" && phaseRef.current !== "connected") {
        arm(WIFI_AUTOSCAN_INTERVAL_MS);
        return;
      }
      const ok = await refreshRef.current();
      if (stopped || !alive.current) return;
      failures = ok ? 0 : failures + 1;
      arm(wifiAutoscanDelayMs(failures));
    };
    arm(WIFI_AUTOSCAN_INTERVAL_MS);
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, []);

  // One connect attempt. Returns whether it succeeded, so a
  // saved network with a stale PSK can fall through to the
  // password field instead of failing forever. `fromPassword`
  // keeps a wrong typed password in the password field with the
  // error (instead of dropping back to the list and losing it).
  const connect = async (
    ssid: string,
    psk: string,
    fromPassword: boolean,
    identity?: string,
    method?: "peap" | "ttls",
  ): Promise<boolean> => {
    setPhase("connecting");
    setConnectingSsid(ssid);
    setError("");
    const cmd =
      "sevyn net wifi connect " +
      q(ssid) +
      (psk ? " " + q(psk) : "") +
      (identity ? " --identity " + q(identity) : "") +
      (method ? " --eap " + method : "");
    const raw = await Sevyn.execAsync(cmd);
    if (!alive.current) return false;
    const { code, out } = execResult(raw);
    if (code !== 0) {
      setError(wifiConnectError(out, STRINGS.connectFailed, code));
      setPhase(fromPassword ? "password" : "list");
      return false;
    }
    props.setState({ wifi: ssid });
    setConnectedSsid(ssid);
    setPassword("");
    setUsername("");
    // Captive portal: note + Sign in button on the Connected
    // view, NOT an auto-launch — onboarding is a gated
    // full-screen flow and an app window over it can strand
    // setup; the explicit button opens the same portal page
    // and Continue stays available either way.
    const verdict = parseWifiCaptive(out);
    setCaptivePortal(verdict.captive === "yes" ? verdict.portal : null);
    if (verdict.captive === "yes")
      Sevyn.log("ONBOARDING wifi captive portal " + (verdict.portal ?? "none"));
    setPhase("connected");
    return true;
  };

  const pickNetwork = (net: WifiMenuNetwork): void => {
    if (phase === "connecting" || phase === "loading") return;
    if (net.ssid === connectedSsid) return;
    if (!net.secured || net.saved) {
      // Open, or a saved secured network on its stored
      // credentials. A stale saved PSK fails here and the
      // password field opens so it can be re-typed (the
      // top-bar menu's shape — a saved network used to fail
      // forever with no way to re-enter it).
      void connect(net.ssid, "", false).then((ok) => {
        if (!ok && net.secured && alive.current) {
          setSelected(net);
          setPassword("");
          setUsername("");
          setPhase("password");
        }
      });
      return;
    }
    setSelected(net);
    setPassword("");
    setUsername("");
    setError("");
    setPhase("password");
  };

  const turnOn = async (): Promise<void> => {
    setPhase("loading");
    const raw = await Sevyn.execAsync("sevyn net wifi on");
    if (!alive.current) return;
    if (execResult(raw).code !== 0) {
      setError(STRINGS.turnOnFailed);
      setPhase("off");
      return;
    }
    await load();
  };

  const skipWifi = (): void => {
    // Kevon 2026-12-08: skipping while connected keeps the
    // network — the connected SSID stays state.wifi and Ready
    // shows it. Skipping while not connected records "Offline"
    // (D2) and Ready shows "Offline - set up later". The radio
    // itself is untouched either way.
    props.setState({ wifi: connectedSsid ?? "Offline" });
    setPassword("");
    props.next();
  };

  const accent = resolveAccent(props.accent, props.mode);
  const enterprise = selected?.akm === "enterprise";
  const canConnect =
    password.length > 0 &&
    (!enterprise || username.trim().length > 0) &&
    phase === "password";

  const rows = networks.map((net, i) => (
    <React.Fragment key={net.ssid}>
      {i > 0 ? (
        <View style={{ height: 1, backgroundColor: ROW_DIVIDER[props.mode] }} />
      ) : null}
      <Pressable
        testID={"onboarding-wifi-network-" + net.ssid}
        onPress={() => pickNetwork(net)}
        style={{
          width: "100%",
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
          paddingVertical: 10,
        }}
      >
        <Text
          style={{
            fontSize: 15,
            fontWeight: net.ssid === connectedSsid ? "bold" : "normal",
            color: TITLE_COLOR[props.mode],
          }}
        >
          {(net.ssid === connectedSsid ? "✓ " : "") + net.ssid}
        </Text>
        <Text style={{ fontSize: 13, color: SUB_COLOR[props.mode] }}>
          {wifiNetworkShortcut(net)}
        </Text>
      </Pressable>
    </React.Fragment>
  ));

  return (
    <React.Fragment>
      <Text
        style={{
          fontSize: 32,
          fontWeight: "bold",
          color: TITLE_COLOR[props.mode],
          textAlign: "center",
        }}
      >
        {STRINGS.wifiTitle}
      </Text>
      <Text
        style={{
          fontSize: 15.5,
          color: SUB_COLOR[props.mode],
          textAlign: "center",
          marginTop: 12,
        }}
      >
        {STRINGS.wifiBody}
      </Text>

      {phase === "loading" ? (
        <Text
          style={{
            fontSize: 15,
            color: SUB_COLOR[props.mode],
            textAlign: "center",
            marginTop: 20,
          }}
        >
          {STRINGS.scanning}
        </Text>
      ) : null}

      {phase === "connecting" ? (
        <Text
          style={{
            fontSize: 15,
            color: SUB_COLOR[props.mode],
            textAlign: "center",
            marginTop: 20,
          }}
        >
          {STRINGS.connecting + connectingSsid + "…"}
        </Text>
      ) : null}

      {phase === "connected" && connectedSsid ? (
        <React.Fragment>
          <Text
            style={{
              fontSize: 15,
              fontWeight: "bold",
              color: CONNECTED_GREEN,
              textAlign: "center",
              marginTop: 20,
            }}
          >
            {"✓ " + STRINGS.connected + connectedSsid}
          </Text>
          {captivePortal ? (
            <React.Fragment>
              <Text
                style={{
                  fontSize: 13,
                  color: SUB_COLOR[props.mode],
                  textAlign: "center",
                  marginTop: 12,
                }}
              >
                {STRINGS.captiveNote}
              </Text>
              <Pressable
                testID="onboarding-wifi-captive-signin"
                onPress={() => Sevyn.launchApp("browser", captivePortal)}
                style={{
                  width: "100%",
                  height: BUTTON_HEIGHT,
                  marginTop: 12,
                  backgroundColor: accentFill(props.accent, props.mode),
                  borderRadius: BUTTON_HEIGHT / 2,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text style={{ fontSize: 15, fontWeight: "bold", color: accent.onFill }}>
                  {STRINGS.captiveSignIn}
                </Text>
              </Pressable>
            </React.Fragment>
          ) : null}
        </React.Fragment>
      ) : null}

      {phase === "off" ? (
        <React.Fragment>
          <Text
            style={{
              fontSize: 15,
              color: SUB_COLOR[props.mode],
              textAlign: "center",
              marginTop: 20,
            }}
          >
            {STRINGS.wifiOff}
          </Text>
          <Pressable
            testID="onboarding-wifi-turn-on"
            onPress={() => void turnOn()}
            style={{
              width: "100%",
              height: BUTTON_HEIGHT,
              marginTop: 20,
              backgroundColor: accentFill(props.accent, props.mode),
              borderRadius: BUTTON_HEIGHT / 2,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ fontSize: 15, fontWeight: "bold", color: accent.onFill }}>
              {STRINGS.turnOn}
            </Text>
          </Pressable>
        </React.Fragment>
      ) : null}

      {phase === "unavailable" ? (
        <Text
          style={{
            fontSize: 15,
            color: SUB_COLOR[props.mode],
            textAlign: "center",
            marginTop: 20,
          }}
        >
          {STRINGS.unavailable}
        </Text>
      ) : null}

      {phase === "list" || phase === "connected" ? (
        <View style={{ width: "100%", marginTop: 20 }}>
          {networks.length === 0 ? (
            <React.Fragment>
              <Text
                style={{
                  fontSize: 15,
                  color: SUB_COLOR[props.mode],
                  textAlign: "center",
                }}
              >
                {STRINGS.noNetworks}
              </Text>
              <Pressable testID="onboarding-wifi-rescan" onPress={() => void load()}>
                <Text
                  style={{
                    fontSize: 15,
                    color: accent.fill,
                    textAlign: "center",
                    marginTop: 12,
                  }}
                >
                  {STRINGS.rescan}
                </Text>
              </Pressable>
            </React.Fragment>
          ) : (
            rows
          )}
        </View>
      ) : null}

      {phase === "password" && selected ? (
        <React.Fragment>
          <Text
            style={{
              fontSize: 15,
              fontWeight: "bold",
              color: TITLE_COLOR[props.mode],
              textAlign: "center",
              marginTop: 20,
            }}
          >
            {STRINGS.joinTitle + selected.ssid}
          </Text>
          {enterprise ? (
            <React.Fragment>
              <Text
                style={{
                  fontSize: 13,
                  color: SUB_COLOR[props.mode],
                  textAlign: "center",
                  marginTop: 8,
                }}
              >
                {STRINGS.enterpriseBody}
              </Text>
              <TextInput
                testID="onboarding-wifi-username"
                value={username}
                onChangeText={setUsername}
                placeholder={STRINGS.usernamePlaceholder}
                autoFocus
                style={{
                  width: "100%",
                  height: BUTTON_HEIGHT,
                  backgroundColor: INPUT_BG[props.mode],
                  borderRadius: BUTTON_HEIGHT / 2,
                  paddingLeft: 16,
                  paddingRight: 16,
                  marginTop: 12,
                  fontSize: 15,
                  color: TITLE_COLOR[props.mode],
                }}
              />
            </React.Fragment>
          ) : null}
          <TextInput
            testID="onboarding-wifi-password"
            value={password}
            onChangeText={setPassword}
            placeholder={STRINGS.passwordPlaceholder}
            secureTextEntry={true}
            autoFocus={!enterprise}
            style={{
              width: "100%",
              height: BUTTON_HEIGHT,
              backgroundColor: INPUT_BG[props.mode],
              borderRadius: BUTTON_HEIGHT / 2,
              paddingLeft: 16,
              paddingRight: 16,
              marginTop: 12,
              fontSize: 15,
              color: TITLE_COLOR[props.mode],
            }}
          />
          {enterprise ? (
            <View style={{ width: "100%", flexDirection: "row", marginTop: 12 }}>
              {(["peap", "ttls"] as const).map((method) => (
                <Pressable
                  key={method}
                  testID={"onboarding-wifi-eap-" + method}
                  onPress={() => setEap(method)}
                  style={{
                    flex: 1,
                    height: 36,
                    borderRadius: 18,
                    backgroundColor:
                      eap === method
                        ? accentFill(props.accent, props.mode)
                        : INPUT_BG[props.mode],
                    justifyContent: "center",
                    alignItems: "center",
                    marginRight: method === "peap" ? 8 : 0,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 14,
                      fontWeight: eap === method ? "bold" : "normal",
                      color: eap === method ? accent.onFill : TITLE_COLOR[props.mode],
                    }}
                  >
                    {method.toUpperCase()}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}
          {error !== "" ? (
            <Text
              style={{
                fontSize: 13,
                color: ERROR_TEXT,
                textAlign: "center",
                marginTop: 12,
              }}
            >
              {error}
            </Text>
          ) : null}
          <Pressable
            testID="onboarding-wifi-connect"
            onPress={() => {
              if (canConnect)
                void connect(
                  selected.ssid,
                  password,
                  true,
                  enterprise ? username.trim() : undefined,
                  enterprise ? eap : undefined,
                );
            }}
            style={{
              width: "100%",
              height: BUTTON_HEIGHT,
              marginTop: 20,
              backgroundColor: canConnect
                ? accentFill(props.accent, props.mode)
                : DISABLED_BUTTON_BG,
              borderRadius: BUTTON_HEIGHT / 2,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ fontSize: 15, fontWeight: "bold", color: "#ffffff" }}>
              {STRINGS.connect}
            </Text>
          </Pressable>
          <Pressable
            testID="onboarding-wifi-cancel"
            onPress={() => {
              setSelected(null);
              setPassword("");
              setUsername("");
              setError("");
              setPhase("list");
            }}
          >
            <Text
              style={{
                fontSize: 15,
                color: SUB_COLOR[props.mode],
                textAlign: "center",
                marginTop: 12,
              }}
            >
              {STRINGS.cancel}
            </Text>
          </Pressable>
        </React.Fragment>
      ) : null}

      {phase === "list" && error !== "" ? (
        <Text
          style={{
            fontSize: 13,
            color: ERROR_TEXT,
            textAlign: "center",
            marginTop: 12,
          }}
        >
          {error}
        </Text>
      ) : null}

      {/* The skip pill is always present (D2) — including on the
          Connected screen, where it advances with the network
          kept (Kevon 2026-12-08: the SSID stays state.wifi). */}
      <Pressable
        testID="onboarding-skip-wifi"
        onPress={skipWifi}
        style={{
          width: "100%",
          height: BUTTON_HEIGHT,
          marginTop: 20,
          backgroundColor: SKIP_BUTTON_BG,
          borderRadius: BUTTON_HEIGHT / 2,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ fontSize: 15, fontWeight: "bold", color: "#ffffff" }}>
          {STRINGS.skip}
        </Text>
      </Pressable>
    </React.Fragment>
  );
}
