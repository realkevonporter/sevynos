// SevynOS Find My (Kevon 2027-01-01): this device's real location
// from sevyn-locationd (GPS/manual/approximate IP, source labelled),
// battery, Sevyn ID handle, and tailnet peer devices. Other devices
// honestly show "Location not shared yet" — no cross-device location
// reporting service exists yet, and Find My never invents a location.
import * as React from "react";
import { View, Text, ScrollView, Pressable } from "./host";
import { runCliAsync } from "./cli";
import {
  Fix,
  Peer,
  parseFix,
  parsePeers,
  parseId,
  parseBattery,
  sourceLabel,
  placeLabel,
  ageLabel,
} from "./find-my-lib";

export function FindMy() {
  const [fix, setFix] = React.useState<Fix | null>(null);
  const [lastFix, setLastFix] = React.useState<Fix | null>(null);
  const [error, setError] = React.useState("");
  const [battery, setBattery] = React.useState("unknown");
  const [hostname, setHostname] = React.useState("");
  const [tailnet, setTailnet] = React.useState("");
  const [peers, setPeers] = React.useState<Peer[]>([]);
  const [handle, setHandle] = React.useState("");
  const [signedIn, setSignedIn] = React.useState(false);
  const [busy, setBusy] = React.useState(false);

  const refresh = React.useCallback(async () => {
    setBusy(true);
    const [loc, last, bat, ts, id] = await Promise.all([
      runCliAsync("sevyn location get --app find-my"),
      runCliAsync("sevyn location last --app find-my"),
      runCliAsync("sevyn battery"),
      runCliAsync("sevyn tailscale status"),
      runCliAsync("sevyn id status"),
    ]);
    const parsed = parseFix(loc.out);
    if (parsed.fix) {
      setFix(parsed.fix);
      setError("");
    } else
      setError(
        parsed.error ||
          "Location unavailable. Turn on Location Services in Settings > Privacy.",
      );
    const lp = parseFix(last.out);
    if (lp.fix) setLastFix(lp.fix);
    setBattery(parseBattery(bat.out));
    const p = parsePeers(ts.out);
    setHostname(p.hostname);
    setTailnet(p.tailnet);
    setPeers(p.peers);
    const i = parseId(id.out);
    setSignedIn(i.signedIn);
    setHandle(i.handle);
    setBusy(false);
  }, []);

  React.useEffect(() => {
    refresh();
  }, [refresh]);
  const shown = fix || lastFix;
  const card = {
    backgroundColor: "#111a24",
    borderRadius: 18,
    padding: 22,
    marginTop: 18,
  };
  return (
    <ScrollView style={{ flex: 1, backgroundColor: "#0b0f14" }}>
      <View style={{ padding: 32 }}>
        <Text style={{ color: "#ffffff", fontSize: 32, fontWeight: "700" }}>Find My</Text>
        <Text style={{ color: "#9fb3c8", fontSize: 15, marginTop: 6 }}>
          {signedIn ? "Signed in as " + handle : "Not signed in to Sevyn ID"}
        </Text>
        <View style={card}>
          <Text style={{ color: "#38bdf8", fontSize: 14, fontWeight: "700" }}>
            THIS DEVICE
          </Text>
          <Text
            style={{ color: "#ffffff", fontSize: 24, fontWeight: "700", marginTop: 8 }}
          >
            {hostname || "SevynOS device"}
          </Text>
          {shown ? (
            <View>
              <Text style={{ color: "#e2e8f0", fontSize: 18, marginTop: 10 }}>
                {placeLabel(shown)}
              </Text>
              <Text style={{ color: "#9fb3c8", fontSize: 15, marginTop: 6 }}>
                {sourceLabel(shown)}
                {fix ? "" : " · last known " + ageLabel(shown.ts, Date.now())}
              </Text>
              <Text style={{ color: "#64748b", fontSize: 14, marginTop: 6 }}>
                {shown.latitude.toFixed(5) + ", " + shown.longitude.toFixed(5)}
              </Text>
            </View>
          ) : (
            <Text style={{ color: "#fbbf24", fontSize: 16, marginTop: 10 }}>
              {error || "Finding your location…"}
            </Text>
          )}
          {fix && error ? (
            <Text style={{ color: "#fbbf24", fontSize: 14, marginTop: 8 }}>{error}</Text>
          ) : null}
          <Text style={{ color: "#9fb3c8", fontSize: 15, marginTop: 14 }}>
            Battery {battery}
            {tailnet ? " · " + tailnet : ""}
          </Text>
          <Pressable
            disabled={busy}
            onPress={refresh}
            style={{
              backgroundColor: "#0ea5e9",
              borderRadius: 12,
              padding: 14,
              marginTop: 18,
              alignItems: "center",
            }}
          >
            <Text style={{ color: "#ffffff", fontSize: 16, fontWeight: "700" }}>
              {busy ? "Refreshing…" : "Refresh location"}
            </Text>
          </Pressable>
        </View>
        <Text
          style={{ color: "#ffffff", fontSize: 22, fontWeight: "700", marginTop: 32 }}
        >
          Devices
        </Text>
        {peers.length === 0 ? (
          <Text style={{ color: "#9fb3c8", fontSize: 15, marginTop: 10 }}>
            No other devices found on your tailnet.
          </Text>
        ) : (
          peers.map((p) => (
            <View key={p.ip} style={card}>
              <Text style={{ color: "#ffffff", fontSize: 19, fontWeight: "700" }}>
                {p.host}
              </Text>
              <Text style={{ color: "#9fb3c8", fontSize: 15, marginTop: 6 }}>{p.ip}</Text>
              <Text style={{ color: "#fbbf24", fontSize: 15, marginTop: 8 }}>
                Location not shared yet
              </Text>
            </View>
          ))
        )}
        <Text style={{ color: "#64748b", fontSize: 13, marginTop: 28 }}>
          Other devices will appear with locations when Sevyn ID device location sharing
          is available. Find My never guesses a device's location.
        </Text>
      </View>
    </ScrollView>
  );
}
