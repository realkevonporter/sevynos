// Find My pure parsers/formatters. No host calls, unit-tested.
export type Fix = {
  latitude: number;
  longitude: number;
  accuracy: number;
  source: string;
  city: string;
  region: string;
  country: string;
  ts: number;
};
export type Peer = { ip: string; host: string };
export function parseFix(out: string): { fix: Fix | null; error: string } {
  const line = out.trim().split("\n").filter(Boolean).pop() || "";
  try {
    const j: any = JSON.parse(line);
    if (!j.ok) return { fix: null, error: String(j.error || "Location unavailable.") };
    const fix: Fix = {
      latitude: Number(j.latitude),
      longitude: Number(j.longitude),
      accuracy: Number(j.accuracy),
      source: String(j.source || "unknown"),
      city: String(j.city || ""),
      region: String(j.region || ""),
      country: String(j.country || ""),
      ts: Number(j.ts || 0),
    };
    if (!Number.isFinite(fix.latitude) || !Number.isFinite(fix.longitude))
      return { fix: null, error: "Location service returned an invalid fix." };
    return { fix, error: "" };
  } catch {
    return { fix: null, error: line || "Location unavailable." };
  }
}
export function sourceLabel(f: Fix): string {
  const s =
    f.source === "gps"
      ? "GPS"
      : f.source === "manual"
        ? "Set manually"
        : f.source === "ip"
          ? "Approximate (IP)"
          : f.source;
  return (
    s +
    (Number.isFinite(f.accuracy) && f.accuracy > 0
      ? " · ±" + Math.round(f.accuracy) + " m"
      : "")
  );
}
export function placeLabel(f: Fix): string {
  return [f.city, f.region, f.country].filter(Boolean).join(", ") || "Current location";
}
export function parsePeers(out: string): {
  hostname: string;
  tailnet: string;
  status: string;
  peers: Peer[];
} {
  let hostname = "",
    tailnet = "",
    status = "unknown";
  const peers: Peer[] = [];
  for (const line of out.split("\n")) {
    if (line.startsWith("hostname: ")) hostname = line.slice(10).trim();
    else if (line.startsWith("tailnet: ")) tailnet = line.slice(9).trim();
    else if (line.startsWith("status: ")) status = line.slice(8).trim();
    else if (line.startsWith("peer: ")) {
      const p = line.slice(6).trim().split(/\s+/);
      if (p.length >= 2) peers.push({ ip: p[0], host: p[1] });
    }
  }
  return { hostname, tailnet, status, peers };
}
export function parseId(out: string): { signedIn: boolean; handle: string } {
  const m = out.match(/signed_in=(\d+)\s+handle=(\S*)/);
  return { signedIn: !!m && m[1] === "1", handle: m ? m[2] : "" };
}
export function parseBattery(out: string): string {
  const m =
    out.match(/^battery=([^\s]+)(?:\s+.*battery\.state=(\S+))?/m) ||
    out.match(/battery=([^\n]+)/);
  if (!m) return "unknown";
  const state = out.match(/battery\.state=(\S+)/);
  return m[1] + "%" + (state ? " · " + state[1] : "");
}
export function ageLabel(ts: number, now: number): string {
  if (!ts) return "";
  const s = Math.max(0, Math.floor(now / 1000 - ts));
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + " min ago";
  if (s < 86400) return Math.floor(s / 3600) + " hr ago";
  return Math.floor(s / 86400) + " days ago";
}
