// SevynOS Disk Utility (Kevon 2027-01-01): disks + partitions,
// verify, eject/mount, erase and partition — removable/external
// only, enforced again in the `sevyn disk` backend. Destructive
// flows are two-step and name the exact device.
import * as React from "react";
import { View, Text, ScrollView, Pressable, TextInput } from "./host";
import { runCliAsync } from "./cli";
import { fmtBytes } from "./Monitor";

type Part = {
  disk: string; dev: string; bytes: number; fs: string; label: string;
  mount: string; used: number | null; free: number | null; system: boolean;
};
type Disk = {
  name: string; bytes: number; removable: boolean; system: boolean;
  model: string; parts: Part[];
};

function parse(out: string): Disk[] {
  const disks: Disk[] = [];
  for (const line of out.split("\n")) {
    let m = line.match(/^disk=(\S+) (\d+) (\d) (\d) (\S+)$/);
    if (m) {
      disks.push({ name: m[1], bytes: Number(m[2]), removable: m[3] === "1",
        system: m[4] === "1", model: m[5].replace(/_/g, " "), parts: [] });
      continue;
    }
    m = line.match(/^part=(\S+) (\S+) (\d+) (\S+) (\S+) (\S+) (\S+) (\S+) (\d)$/);
    if (m) {
      const d = disks.find((x) => x.name === m![1]);
      if (d) d.parts.push({ disk: m[1], dev: m[2], bytes: Number(m[3]),
        fs: m[4], label: m[5].replace(/_/g, " "),
        mount: m[6] === "-" ? "" : m[6].replace(/_/g, " "),
        used: m[7] === "unknown" ? null : Number(m[7]),
        free: m[8] === "unknown" ? null : Number(m[8]),
        system: m[9] === "1" });
    }
  }
  return disks;
}

const btn = {
  backgroundColor: "#1c2733", borderRadius: 8, paddingVertical: 8,
  paddingHorizontal: 14, marginRight: 8, marginTop: 8,
} as const;
const btnText = { color: "#e2e8f0", fontSize: 14, fontWeight: "600" } as const;

export function DiskUtility() {
  const [disks, setDisks] = React.useState<Disk[]>([]);
  const [error, setError] = React.useState("");
  const [status, setStatus] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [confirm, setConfirm] = React.useState<{
    op: "erase" | "partition"; dev: string;
  } | null>(null);
  const [fs, setFs] = React.useState<"vfat" | "ext4">("vfat");
  const [label, setLabel] = React.useState("SEVYN");

  const refresh = React.useCallback(() => {
    runCliAsync("sevyn disk list").then((r) => {
      if (r.code !== 0) {
        setError("Disk tools unavailable — update SevynOS, then reopen Disk Utility.");
        return;
      }
      setError("");
      setDisks(parse(r.out));
    });
  }, []);
  React.useEffect(refresh, [refresh]);

  const run = (cmd: string, done: string) => {
    setBusy(true); setStatus("Working…");
    runCliAsync(cmd).then((r) => {
      setBusy(false);
      setStatus(r.code === 0 ? done : (r.out.trim() || "Failed."));
      setConfirm(null);
      refresh();
    });
  };

  return (
    <ScrollView style={{ flex: 1, backgroundColor: "#0b0f14", padding: 24 }}>
      <Text style={{ color: "#f1f5f9", fontSize: 30, fontWeight: "700" }}>
        Disk Utility
      </Text>
      <Text style={{ color: "#9fb3c8", fontSize: 14, marginTop: 6 }}>
        Erase and Partition work on removable/external disks only.
        The SevynOS system disk is always protected.
      </Text>
      {error ? (
        <Text style={{ color: "#f87171", fontSize: 15, marginTop: 16 }}>{error}</Text>
      ) : null}
      {status ? (
        <Text style={{ color: "#7dd3fc", fontSize: 14, marginTop: 12 }}>{status}</Text>
      ) : null}

      {confirm ? (
        <View style={{ backgroundColor: "#2a1414", borderRadius: 12, padding: 16, marginTop: 18 }}>
          <Text style={{ color: "#fecaca", fontSize: 17, fontWeight: "700" }}>
            {confirm.op === "erase" ? "Erase" : "Partition"} /dev/{confirm.dev}?
          </Text>
          <Text style={{ color: "#fca5a5", fontSize: 14, marginTop: 6 }}>
            All data on /dev/{confirm.dev} will be erased. This cannot be undone.
          </Text>
          <View style={{ flexDirection: "row", marginTop: 10 }}>
            {(["vfat", "ext4"] as const).map((f) => (
              <Pressable key={f} onPress={() => setFs(f)}
                style={{ ...btn, backgroundColor: fs === f ? "#2563eb" : "#1c2733" }}>
                <Text style={btnText}>{f === "vfat" ? "FAT32 (vfat)" : "ext4"}</Text>
              </Pressable>
            ))}
          </View>
          <TextInput value={label} onChangeText={setLabel}
            style={{ backgroundColor: "#0b0f14", color: "#e2e8f0", borderRadius: 8,
              padding: 10, marginTop: 12, fontSize: 15 }} />
          <View style={{ flexDirection: "row" }}>
            <Pressable disabled={busy}
              onPress={() => run(
                `sevyn disk ${confirm.op} ${confirm.dev} ${fs} ${label.trim() || "SEVYN"} --confirm /dev/${confirm.dev}`,
                `Done: /dev/${confirm.dev} is now ${fs} “${label.trim() || "SEVYN"}”.`)}
              style={{ ...btn, backgroundColor: "#b91c1c" }}>
              <Text style={btnText}>Erase /dev/{confirm.dev}</Text>
            </Pressable>
            <Pressable onPress={() => setConfirm(null)} style={btn}>
              <Text style={btnText}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {disks.map((d) => (
        <View key={d.name}
          style={{ backgroundColor: "#111a24", borderRadius: 12, padding: 16, marginTop: 16 }}>
          <Text style={{ color: "#e2e8f0", fontSize: 18, fontWeight: "700" }}>
            {d.model} · /dev/{d.name} · {fmtBytes(d.bytes)}
          </Text>
          <Text style={{ color: "#9fb3c8", fontSize: 13, marginTop: 4 }}>
            {d.system ? "SevynOS system disk — protected"
              : d.removable ? "Removable / external" : "Internal"}
          </Text>
          {d.parts.map((p) => {
            const pct = p.used !== null && p.bytes > 0
              ? Math.min(100, (p.used / p.bytes) * 100) : null;
            return (
              <View key={p.dev} style={{ marginTop: 14 }}>
                <Text style={{ color: "#e2e8f0", fontSize: 15, fontWeight: "600" }}>
                  {p.label !== "-" ? p.label + " · " : ""}/dev/{p.dev} · {fmtBytes(p.bytes)} · {p.fs}
                  {p.system ? " · system" : ""}
                </Text>
                <Text style={{ color: "#9fb3c8", fontSize: 13, marginTop: 2 }}>
                  {p.mount ? `Mounted at ${p.mount} · ${fmtBytes(p.used)} used · ${fmtBytes(p.free)} free`
                    : "Not mounted"}
                </Text>
                {pct !== null ? (
                  <View style={{ height: 8, borderRadius: 4, backgroundColor: "#1c2733", marginTop: 6 }}>
                    <View style={{ height: 8, borderRadius: 4,
                      backgroundColor: pct >= 90 ? "#f87171" : "#38bdf8",
                      width: pct + "%" }} />
                  </View>
                ) : null}
                <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
                  {p.mount ? (
                    <Pressable disabled={busy || p.system} style={btn}
                      onPress={() => run(`sevyn disk eject ${p.dev}`, `Ejected /dev/${p.dev}.`)}>
                      <Text style={btnText}>Eject</Text>
                    </Pressable>
                  ) : (
                    <>
                      <Pressable disabled={busy} style={btn}
                        onPress={() => run(`sevyn disk mount ${p.dev}`, `Mounted /dev/${p.dev}.`)}>
                        <Text style={btnText}>Mount</Text>
                      </Pressable>
                      <Pressable disabled={busy} style={btn}
                        onPress={() => run(`sevyn disk verify ${p.dev}`, `Verify /dev/${p.dev}: ok.`)}>
                        <Text style={btnText}>Verify</Text>
                      </Pressable>
                    </>
                  )}
                  {d.removable && !d.system ? (
                    <Pressable disabled={busy} style={btn}
                      onPress={() => setConfirm({ op: "erase", dev: p.dev })}>
                      <Text style={{ ...btnText, color: "#fca5a5" }}>Erase…</Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            );
          })}
          {d.removable && !d.system ? (
            <View style={{ flexDirection: "row" }}>
              <Pressable disabled={busy} style={btn}
                onPress={() => setConfirm({ op: "partition", dev: d.name })}>
                <Text style={{ ...btnText, color: "#fca5a5" }}>
                  Partition whole disk…
                </Text>
              </Pressable>
              <Pressable disabled={busy} style={btn}
                onPress={() => run(`sevyn disk eject ${d.name}`, `Ejected /dev/${d.name}.`)}>
                <Text style={btnText}>Eject disk</Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ))}
      <Pressable onPress={refresh} style={{ ...btn, alignSelf: "flex-start", marginTop: 18 }}>
        <Text style={btnText}>Refresh</Text>
      </Pressable>
    </ScrollView>
  );
}
