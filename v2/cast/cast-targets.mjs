// SevynOS casting — discovery + cast target model (v2/cast).
//
// One target model over three discovery worlds:
//   AirPlay    mDNS _airplay._tcp (AirPlay 2 video/audio) and
//              _raop._tcp (AirPlay 1 audio, "Remote Audio Output")
//   Chromecast mDNS _googlecast._tcp
//   DLNA       SSDP urn:schemas-upnp-org:device:MediaRenderer:1
//              (parsed in dlna.mjs; the model + registry live here)
//
// This file is pure: DNS wire parsing/building, TXT parsing, target
// normalization, and the registry. Sockets live in castd.mjs, so every
// parser here is unit-tested against hand-built packets in
// test-cast.mjs with no network.
//
// A CastTarget is the JSON shape `sevyn cast list` prints and the
// Music cast picker renders:
//   { id, name, kind, host, port, protocols, txt, lastSeenMs }
// kind: "airplay" | "chromecast" | "dlna". protocols lists every
// sender protocol the same physical device advertised (a HomePod
// shows up as both _airplay and _raop; the registry merges those
// into ONE target so the picker never shows it twice).

export const MDNS_SERVICE_TYPES = {
  airplay: "_airplay._tcp.local",
  raop: "_raop._tcp.local",
  chromecast: "_googlecast._tcp.local",
};

export const DLNA_DEVICE_TYPE = "urn:schemas-upnp-org:device:MediaRenderer:1";

// DNS record types we care about.
export const DNS_TYPE = { A: 1, PTR: 12, TXT: 16, AAAA: 28, SRV: 33 };

// ---------------------------------------------------------------------
// DNS wire format (RFC 1035 + mDNS RFC 6762). Names may be compressed
// (pointer to an earlier offset); TXT is length-prefixed strings.
// ---------------------------------------------------------------------

function readName(buf, offset) {
  const labels = [];
  let pos = offset;
  let jumped = false;
  let end = offset;
  for (let hops = 0; hops < 32; hops++) {
    if (pos >= buf.length) throw new Error("dns: name past end");
    const len = buf[pos];
    if (len === 0) {
      if (!jumped) end = pos + 1;
      return { name: labels.join("."), end };
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) throw new Error("dns: bad pointer");
      const target = ((len & 0x3f) << 8) | buf[pos + 1];
      if (!jumped) end = pos + 2;
      jumped = true;
      pos = target;
      continue;
    }
    if ((len & 0xc0) !== 0) throw new Error("dns: bad label type");
    if (pos + 1 + len > buf.length) throw new Error("dns: label past end");
    labels.push(buf.toString("utf8", pos + 1, pos + 1 + len));
    pos += 1 + len;
  }
  throw new Error("dns: compression loop");
}

function encodeName(name) {
  const parts = name.replace(/\.$/, "").split(".").filter(Boolean);
  const chunks = [];
  for (const part of parts) {
    const b = Buffer.from(part, "utf8");
    if (b.length > 63) throw new Error("dns: label too long");
    chunks.push(Buffer.from([b.length]), b);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

// One mDNS query packet asking PTR for each service type. QU bit
// (0x8000 in qclass) asks for unicast replies — friendlier on a LAN
// and what most senders do; castd also joins the multicast group so
// announcements land either way.
export function buildMdnsQuery(serviceTypes, { unicast = true } = {}) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // id 0 for mDNS
  header.writeUInt16BE(0, 2); // flags: standard query
  header.writeUInt16BE(serviceTypes.length, 4);
  const questions = serviceTypes.map((type) => {
    const tail = Buffer.alloc(4);
    tail.writeUInt16BE(DNS_TYPE.PTR, 0);
    tail.writeUInt16BE(unicast ? 0x8001 : 0x0001, 2);
    return Buffer.concat([encodeName(type), tail]);
  });
  return Buffer.concat([header, ...questions]);
}

// Parse an mDNS response/announcement into records:
// [{ name, type, class, ttl, data }] where data is:
//   PTR -> target name string
//   SRV -> { priority, weight, port, target }
//   TXT -> { key: value } (keys lower-cased; bare keys -> true)
//   A   -> "1.2.3.4", AAAA -> raw bytes hex (we dial IPv4 first)
export function parseDnsMessage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    throw new Error("dns: packet too short");
  }
  const qd = buf.readUInt16BE(4);
  const counts = [buf.readUInt16BE(6), buf.readUInt16BE(8), buf.readUInt16BE(10)];
  let pos = 12;
  for (let i = 0; i < qd; i++) {
    pos = readName(buf, pos).end + 4;
    if (pos > buf.length) throw new Error("dns: question past end");
  }
  const records = [];
  for (const count of counts) {
    for (let i = 0; i < count; i++) {
      const { name, end } = readName(buf, pos);
      pos = end;
      if (pos + 10 > buf.length) throw new Error("dns: record past end");
      const type = buf.readUInt16BE(pos);
      const cls = buf.readUInt16BE(pos + 2) & 0x7fff;
      const ttl = buf.readUInt32BE(pos + 4);
      const rdlen = buf.readUInt16BE(pos + 8);
      const rdata = pos + 10;
      if (rdata + rdlen > buf.length) throw new Error("dns: rdata past end");
      let data = null;
      if (type === DNS_TYPE.PTR) {
        data = readName(buf, rdata).name;
      } else if (type === DNS_TYPE.SRV && rdlen >= 7) {
        data = {
          priority: buf.readUInt16BE(rdata),
          weight: buf.readUInt16BE(rdata + 2),
          port: buf.readUInt16BE(rdata + 4),
          target: readName(buf, rdata + 6).name,
        };
      } else if (type === DNS_TYPE.TXT) {
        data = parseTxtRecord(buf.subarray(rdata, rdata + rdlen));
      } else if (type === DNS_TYPE.A && rdlen === 4) {
        data = [...buf.subarray(rdata, rdata + 4)].join(".");
      } else if (type === DNS_TYPE.AAAA) {
        data = buf.subarray(rdata, rdata + rdlen).toString("hex");
      }
      records.push({ name, type, class: cls, ttl, data });
      pos = rdata + rdlen;
    }
  }
  return records;
}

// TXT rdata: sequence of <len><"key=value"> strings.
export function parseTxtRecord(buf) {
  const out = {};
  let pos = 0;
  while (pos < buf.length) {
    const len = buf[pos];
    pos += 1;
    if (len === 0) continue;
    if (pos + len > buf.length) throw new Error("dns: txt past end");
    const s = buf.toString("utf8", pos, pos + len);
    pos += len;
    const eq = s.indexOf("=");
    if (eq < 0) out[s.toLowerCase()] = true;
    else out[s.slice(0, eq).toLowerCase()] = s.slice(eq + 1);
  }
  return out;
}

// ---------------------------------------------------------------------
// Target normalization
// ---------------------------------------------------------------------

function slug(s) {
  return String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Instance name from a service instance FQDN:
// "Living Room._airplay._tcp.local" -> "Living Room"
// "A1B2C3D4E5F6@Kitchen._raop._tcp.local" -> "Kitchen" (RAOP prefixes
// the MAC-ish device id before @).
export function instanceName(instanceFqdn, serviceType) {
  let name = instanceFqdn;
  const suffix = "." + serviceType.replace(/\.$/, "");
  if (name.toLowerCase().endsWith(suffix.toLowerCase())) {
    name = name.slice(0, -suffix.length);
  }
  const at = name.indexOf("@");
  if (at >= 0) name = name.slice(at + 1);
  return name;
}

// Turn one mDNS response's records into target sightings. A sighting
// needs PTR (instance) + SRV (host/port); TXT and A enrich it. A
// packet may carry several devices; group by instance name.
export function targetsFromMdns(records, nowMs = Date.now()) {
  const byInstance = new Map();
  const addresses = new Map(); // host fqdn -> ipv4
  for (const r of records) {
    if (r.type === DNS_TYPE.A && typeof r.data === "string") {
      addresses.set(r.name.toLowerCase(), r.data);
    }
  }
  const entry = (instance) => {
    if (!byInstance.has(instance)) byInstance.set(instance, {});
    return byInstance.get(instance);
  };
  for (const r of records) {
    for (const [kind, serviceType] of Object.entries(MDNS_SERVICE_TYPES)) {
      if (r.type === DNS_TYPE.PTR && r.name.toLowerCase() === serviceType) {
        entry(r.data).kind = kind === "raop" ? "airplay" : kind;
        entry(r.data).protocol = kind;
        entry(r.data).serviceType = serviceType;
      }
    }
    if (r.type === DNS_TYPE.SRV && r.data) entry(r.name).srv = r.data;
    if (r.type === DNS_TYPE.TXT && r.data) entry(r.name).txt = r.data;
  }
  const targets = [];
  for (const [instance, e] of byInstance) {
    if (!e.kind || !e.srv) continue; // PTR without SRV: not dialable yet
    const name = instanceName(instance, e.serviceType);
    const host = addresses.get(e.srv.target.toLowerCase()) ?? e.srv.target;
    targets.push({
      id: e.kind + ":" + slug(name) + "@" + host,
      name,
      kind: e.kind,
      host,
      port: e.srv.port,
      protocols: [e.protocol],
      txt: e.txt ?? {},
      lastSeenMs: nowMs,
    });
  }
  return targets;
}

// ---------------------------------------------------------------------
// Registry: merges sightings of the same physical device, expires
// stale ones. Merge key is host — a HomePod advertises _airplay and
// _raop from the same address; a Chromecast and a DLNA renderer in
// one TV share an address too but stay separate kinds (different
// senders, both legitimately pickable), so the key is kind+host.
// ---------------------------------------------------------------------

export class CastRegistry {
  constructor({ ttlMs = 120000 } = {}) {
    this.ttlMs = ttlMs;
    this.byKey = new Map();
  }

  observe(target, nowMs = Date.now()) {
    const key = target.kind + "@" + target.host;
    const prev = this.byKey.get(key);
    if (!prev) {
      this.byKey.set(key, { ...target, lastSeenMs: nowMs });
      return this.byKey.get(key);
    }
    const protocols = [...new Set([...prev.protocols, ...target.protocols])];
    // Prefer the AirPlay 2 port/name over RAOP when both are known:
    // _airplay is the modern surface (HomePod), _raop the fallback.
    const preferNew =
      target.protocols.includes("airplay") && !prev.protocols.includes("airplay");
    const merged = {
      ...prev,
      ...target, // freshest fields win (e.g. DLNA control URLs)
      ...(preferNew ? target : prev), // identity: AirPlay 2 over RAOP
      protocols,
      txt: { ...prev.txt, ...target.txt },
      lastSeenMs: nowMs,
    };
    merged.id = merged.kind + ":" + slug(merged.name) + "@" + merged.host;
    this.byKey.set(key, merged);
    return merged;
  }

  list(nowMs = Date.now()) {
    for (const [key, t] of this.byKey) {
      if (nowMs - t.lastSeenMs > this.ttlMs) this.byKey.delete(key);
    }
    return [...this.byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id, nowMs = Date.now()) {
    return this.list(nowMs).find((t) => t.id === id) ?? null;
  }
}
