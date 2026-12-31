// SevynOS Monitor — system health at a glance (Kevon 2026-12-31,
// suggested by the on-device AI): CPU, load, memory, swap, disk,
// battery, temperature, uptime, and the top processes by memory.
// All numbers are real, read through `sevyn system status` /
// `sevyn storage status` / `sevyn battery`; anything the system
// cannot report shows as unknown, never a made-up zero.
import * as React from "react";
import { View, Text, ScrollView } from "./host";
import { runCliAsync } from "./cli";

type Proc = { pid: string; rss: number; name: string };
type Stats = {
  cpu: number | null;
  cores: string;
  load: string;
  uptime: number | null;
  memUsed: number | null;
  memTotal: number | null;
  swapUsed: number | null;
  swapTotal: number | null;
  temp: string;
  procCount: string;
  procs: Proc[];
  dataUsed: number | null;
  dataTotal: number | null;
  battery: string;
};

function fields(out: string): Record<string, string> {
  const m: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) m[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  return m;
}
function num(v: string | undefined): number | null {
  if (!v || v === "unknown") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
export function fmtBytes(n: number | null): string {
  if (n === null) return "unknown";
  if (n >= 1e9) return (n / 1e9).toFixed(1) + " GB";
  if (n >= 1e6) return (n / 1e6).toFixed(0) + " MB";
  if (n >= 1e3) return (n / 1e3).toFixed(0) + " KB";
  return n + " B";
}
export function fmtUptime(s: number | null): string {
  if (s === null) return "unknown";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return d + "d " + h + "h";
  if (h > 0) return h + "h " + m + "m";
  return m + "m";
}

function Bar(props: { label: string; pct: number | null; detail: string }) {
  const pct = props.pct === null ? 0 : Math.max(0, Math.min(100, props.pct));
  const color = pct >= 90 ? "#f87171" : pct >= 70 ? "#fbbf24" : "#38bdf8";
  return (
    <View style={{ marginTop: 18 }}>
      <View
        style={{
          flexDirection: "row",
          justifyContent: "space-between",
        }}
      >
        <Text style={{ color: "#e2e8f0", fontSize: 16, fontWeight: "600" }}>
          {props.label}
        </Text>
        <Text style={{ color: "#9fb3c8", fontSize: 15 }}>{props.detail}</Text>
      </View>
      <View
        style={{
          height: 12,
          borderRadius: 6,
          backgroundColor: "#1c2733",
          marginTop: 8,
        }}
      >
        <View
          style={{
            height: 12,
            borderRadius: 6,
            backgroundColor: color,
            width: pct + "%",
          }}
        />
      </View>
    </View>
  );
}

export function Monitor() {
  const [stats, setStats] = React.useState<Stats | null>(null);
  const [error, setError] = React.useState("");

  const refresh = React.useCallback(() => {
    Promise.all([
      runCliAsync("sevyn system status"),
      runCliAsync("sevyn storage status"),
      runCliAsync("sevyn battery"),
    ]).then(([sys, sto, bat]) => {
      if (sys.code !== 0) {
        setError("System status unavailable — update SevynOS, then reopen Monitor.");
        return;
      }
      setError("");
      const f = fields(sys.out);
      const s = fields(sto.out);
      const b = fields(bat.out);
      const procs: Proc[] = [];
      for (const line of sys.out.split("\n")) {
        const m = line.match(/^proc=(\d+) (\d+) \d+ (.+)$/);
        if (m) procs.push({ pid: m[1], rss: Number(m[2]), name: m[3] });
      }
      setStats({
        cpu: num(f["cpu.percent"]),
        cores: f["cpu.cores"] || "unknown",
        load:
          (f["load1"] || "?") +
          " / " +
          (f["load5"] || "?") +
          " / " +
          (f["load15"] || "?"),
        uptime: num(f["uptime.seconds"]),
        memUsed: num(f["mem.usedBytes"]),
        memTotal: num(f["mem.totalBytes"]),
        swapUsed: num(f["swap.usedBytes"]),
        swapTotal: num(f["swap.totalBytes"]),
        temp: f["temp.celsius"] || "unknown",
        procCount: f["proc.count"] || "unknown",
        procs,
        dataUsed: num(s["data.usedBytes"]),
        dataTotal: num(s["data.totalBytes"]),
        battery:
          bat.code === 0 && b["battery"]
            ? b["battery"] + "%" + (b["battery.state"] ? " · " + b["battery.state"] : "")
            : "unknown",
      });
    });
  }, []);

  React.useEffect(() => {
    refresh();
    const t = setInterval(refresh, 2000);
    return () => clearInterval(t);
  }, [refresh]);

  const pct = (used: number | null, total: number | null) =>
    used !== null && total !== null && total > 0 ? (used / total) * 100 : null;

  return (
    <ScrollView style={{ flex: 1, backgroundColor: "#0b0f14" }}>
      <View style={{ padding: 32 }}>
        <Text style={{ color: "#ffffff", fontSize: 30, fontWeight: "700" }}>Monitor</Text>
        <Text style={{ color: "#9fb3c8", fontSize: 15, marginTop: 6 }}>
          {stats
            ? "Uptime " +
              fmtUptime(stats.uptime) +
              " · " +
              stats.procCount +
              " processes · load " +
              stats.load
            : "Reading system…"}
        </Text>
        {error ? (
          <Text style={{ color: "#f87171", fontSize: 16, marginTop: 24 }}>{error}</Text>
        ) : null}
        {stats ? (
          <View>
            <Bar
              label="CPU"
              pct={stats.cpu}
              detail={
                (stats.cpu === null ? "unknown" : stats.cpu.toFixed(0) + "%") +
                " · " +
                stats.cores +
                " cores" +
                (stats.temp !== "unknown" ? " · " + stats.temp + "°C" : "")
              }
            />
            <Bar
              label="Memory"
              pct={pct(stats.memUsed, stats.memTotal)}
              detail={fmtBytes(stats.memUsed) + " of " + fmtBytes(stats.memTotal)}
            />
            {stats.swapTotal !== null && stats.swapTotal > 0 ? (
              <Bar
                label="Swap"
                pct={pct(stats.swapUsed, stats.swapTotal)}
                detail={fmtBytes(stats.swapUsed) + " of " + fmtBytes(stats.swapTotal)}
              />
            ) : null}
            <Bar
              label="Disk"
              pct={pct(stats.dataUsed, stats.dataTotal)}
              detail={fmtBytes(stats.dataUsed) + " of " + fmtBytes(stats.dataTotal)}
            />
            <Text
              style={{
                color: "#e2e8f0",
                fontSize: 16,
                fontWeight: "600",
                marginTop: 28,
              }}
            >
              Battery {stats.battery}
            </Text>
            <Text
              style={{
                color: "#e2e8f0",
                fontSize: 18,
                fontWeight: "700",
                marginTop: 28,
              }}
            >
              Top processes by memory
            </Text>
            {stats.procs.map((p) => (
              <View
                key={p.pid}
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  marginTop: 10,
                }}
              >
                <Text style={{ color: "#cfe3f5", fontSize: 15 }}>
                  {p.name}
                  <Text style={{ color: "#64748b", fontSize: 13 }}>
                    {"  pid " + p.pid}
                  </Text>
                </Text>
                <Text style={{ color: "#9fb3c8", fontSize: 15 }}>{fmtBytes(p.rss)}</Text>
              </View>
            ))}
          </View>
        ) : null}
      </View>
    </ScrollView>
  );
}
