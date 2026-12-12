// SevynOS casting — DLNA / UPnP AVTransport sender (v2/cast).
//
// The fully-implementable protocol of the three: SSDP discovery,
// device-description XML, and SOAP control (SetAVTransportURI, Play,
// Pause, Stop, RenderingControl SetVolume). No pairing, no crypto —
// a renderer either answers SOAP or it doesn't, so this sender is
// proven end to end against a mock renderer in test-cast.mjs and is
// expected to work on real TVs/speakers as-is (GF65 LAN proof still
// owed; renderer quirks are real — see README).
//
// Transport is injectable: `httpRequest({method,url,headers,body})`
// resolves {status, headers, body}. castd passes a node:http
// implementation; tests pass the mock renderer.

import { DLNA_DEVICE_TYPE } from "./cast-targets.mjs";

export const AV_TRANSPORT = "urn:schemas-upnp-org:service:AVTransport:1";
export const RENDERING_CONTROL = "urn:schemas-upnp-org:service:RenderingControl:1";
export const CONNECTION_MANAGER = "urn:schemas-upnp-org:service:ConnectionManager:1";

// ---------------------------------------------------------------------
// SSDP
// ---------------------------------------------------------------------

export function buildSsdpSearch({ mx = 2 } = {}) {
  return (
    "M-SEARCH * HTTP/1.1\r\n" +
    "HOST: 239.255.255.250:1900\r\n" +
    'MAN: "ssdp:discover"\r\n' +
    "MX: " +
    mx +
    "\r\n" +
    "ST: " +
    DLNA_DEVICE_TYPE +
    "\r\n" +
    "\r\n"
  );
}

// Parse an SSDP response or NOTIFY (HTTP-like headers). Returns
// { location, st, usn } or null when it is not a MediaRenderer
// advertisement we can use. LOCATION is the description XML URL.
export function parseSsdpMessage(text) {
  const lines = String(text).split(/\r?\n/);
  const headers = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  const st = headers.st ?? headers.nt ?? "";
  if (!st.includes("MediaRenderer")) return null;
  if (!headers.location) return null;
  return { location: headers.location, st, usn: headers.usn ?? "" };
}

// ---------------------------------------------------------------------
// Device description XML. Renderers ship sloppy XML; targeted
// extraction beats a general parser here, and every field we need
// (friendlyName, service controlURLs) is a flat element.
// ---------------------------------------------------------------------

function xmlUnescape(s) {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function tagText(xml, tag) {
  const m = xml.match(
    new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">", "i"),
  );
  return m ? xmlUnescape(m[1].trim()) : null;
}

// -> { name, udn, avTransportUrl, renderingControlUrl } with control
// URLs resolved against the description URL (URLBase honored).
export function parseDeviceDescription(xml, descriptionUrl) {
  const base = tagText(xml, "URLBase") || descriptionUrl;
  const resolve = (u) => (u ? new URL(u, base).toString() : null);
  let avTransportUrl = null;
  let renderingControlUrl = null;
  let connectionManagerUrl = null;
  const services = xml.match(/<service>[\s\S]*?<\/service>/gi) ?? [];
  for (const svc of services) {
    const type = tagText(svc, "serviceType") ?? "";
    const control = tagText(svc, "controlURL");
    if (type.includes("AVTransport")) avTransportUrl = resolve(control);
    if (type.includes("RenderingControl")) {
      renderingControlUrl = resolve(control);
    }
    if (type.includes("ConnectionManager")) {
      connectionManagerUrl = resolve(control);
    }
  }
  return {
    name: tagText(xml, "friendlyName") || "DLNA renderer",
    udn: tagText(xml, "UDN") || "",
    avTransportUrl,
    renderingControlUrl,
    connectionManagerUrl,
    manufacturer: tagText(xml, "manufacturer") || "",
    modelName: tagText(xml, "modelName") || "",
  };
}

// ---------------------------------------------------------------------
// SOAP
// ---------------------------------------------------------------------

export function buildSoapEnvelope(serviceType, action, args) {
  const inner = Object.entries(args)
    .map(([k, v]) => "<" + k + ">" + xmlEscape(v) + "</" + k + ">")
    .join("");
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    "<s:Body>" +
    "<u:" +
    action +
    ' xmlns:u="' +
    serviceType +
    '">' +
    inner +
    "</u:" +
    action +
    ">" +
    "</s:Body></s:Envelope>"
  );
}

// DIDL-Lite metadata for SetAVTransportURI. Renderers that reject an
// empty CurrentURIMetaData (many TVs) accept this shape.
export function buildDidlLite({
  url,
  title,
  mime,
  artist,
  album,
  artworkUrl,
  durationSec,
}) {
  const cls = mime.startsWith("video/")
    ? "object.item.videoItem"
    : "object.item.audioItem.musicTrack";
  return (
    '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
    'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
    '<item id="0" parentID="-1" restricted="1">' +
    "<dc:title>" +
    xmlEscape(title) +
    "</dc:title>" +
    "<upnp:class>" +
    cls +
    "</upnp:class>" +
    (artist
      ? "<upnp:artist>" +
        xmlEscape(artist) +
        "</upnp:artist>" +
        "<dc:creator>" +
        xmlEscape(artist) +
        "</dc:creator>"
      : "") +
    (album ? "<upnp:album>" + xmlEscape(album) + "</upnp:album>" : "") +
    (artworkUrl
      ? "<upnp:albumArtURI>" + xmlEscape(artworkUrl) + "</upnp:albumArtURI>"
      : "") +
    "<res" +
    (durationSec ? ' duration="' + formatUpnpDuration(durationSec) + '"' : "") +
    ' protocolInfo="http-get:*:' +
    xmlEscape(mime) +
    ':*">' +
    xmlEscape(url) +
    "</res>" +
    "</item></DIDL-Lite>"
  );
}

// A SOAP fault carries errorCode/errorDescription in UPnPError.
// Returns { code, description } or null when the body is a success.
export function parseSoapFault(xml) {
  if (!/<[^>]*Fault[ >]/.test(xml)) return null;
  return {
    code: tagText(xml, "errorCode") || "",
    description: tagText(xml, "errorDescription") || "SOAP fault",
  };
}

// UPnP duration "H:MM:SS" (seek target + DIDL res duration).
export function formatUpnpDuration(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  return h + ":" + String(m).padStart(2, "0") + ":" + String(sec).padStart(2, "0");
}

export function parseUpnpDuration(text) {
  if (!text) return null;
  const parts = String(text).split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0];
}

// GetProtocolInfo Sink list -> mime types the renderer accepts.
export function parseProtocolInfo(sink) {
  if (!sink) return [];
  return sink
    .split(",")
    .map((entry) => entry.trim().split(":")[2])
    .filter((mime) => mime && mime !== "*");
}

export class CastError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const MIME_BY_EXT = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  ogg: "audio/ogg",
  wav: "audio/wav",
  mp4: "video/mp4",
  mkv: "video/x-matroska",
  webm: "video/webm",
};

export function mimeForUrl(url) {
  const ext = String(url).split(/[?#]/)[0].split(".").pop().toLowerCase();
  return MIME_BY_EXT[ext] ?? "audio/mpeg";
}

// ---------------------------------------------------------------------
// Sender
// ---------------------------------------------------------------------

export class DlnaSender {
  // target: registry target plus description fields castd resolved
  // (avTransportUrl / renderingControlUrl ride in target.txt-free
  // fields; see castd observeDlna).
  constructor(target, httpRequest) {
    this.target = target;
    this.http = httpRequest;
  }

  async soap(controlUrl, serviceType, action, args) {
    if (!controlUrl) {
      throw new CastError(
        "unsupported",
        this.target.name + " does not expose " + serviceType,
      );
    }
    const res = await this.http({
      method: "POST",
      url: controlUrl,
      headers: {
        "Content-Type": 'text/xml; charset="utf-8"',
        SOAPAction: '"' + serviceType + "#" + action + '"',
      },
      body: buildSoapEnvelope(serviceType, action, args),
    });
    const fault = parseSoapFault(res.body);
    if (fault || res.status >= 400) {
      throw new CastError(
        "renderer-error",
        action +
          " failed on " +
          this.target.name +
          ": " +
          (fault ? fault.description + " (" + fault.code + ")" : "HTTP " + res.status),
      );
    }
    return res.body;
  }

  async play(mediaUrl, opts = {}) {
    const { title = "SevynOS", mime, queue = null } = opts;
    const type = mime ?? mimeForUrl(mediaUrl);
    // Format honesty: when the renderer publishes a Sink list and
    // this mime is not on it, say so before the silent failure.
    if (this.target.connectionManagerUrl) {
      const accepted = await this.protocolInfo().catch(() => []);
      if (accepted.length > 0 && !accepted.includes(type)) {
        throw new CastError(
          "unsupported",
          this.target.name +
            " does not accept " +
            type +
            " (accepts: " +
            accepted.slice(0, 8).join(", ") +
            ")",
        );
      }
    }
    await this.soap(this.target.avTransportUrl, AV_TRANSPORT, "SetAVTransportURI", {
      InstanceID: 0,
      CurrentURI: mediaUrl,
      CurrentURIMetaData: buildDidlLite({ url: mediaUrl, title, mime: type, ...opts }),
    });
    await this.soap(this.target.avTransportUrl, AV_TRANSPORT, "Play", {
      InstanceID: 0,
      Speed: 1,
    });
    this.queue = queue ? [...queue] : [];
    if (this.queue.length > 0) await this.setNextFromQueue();
  }

  // Gapless-ish queue: SetNextAVTransportURI where the renderer
  // supports it; unsupported faults are recorded, not fatal —
  // castd advances the queue itself on STOPPED.
  async setNextFromQueue() {
    const next = this.queue?.[0];
    if (!next) return false;
    try {
      await this.soap(this.target.avTransportUrl, AV_TRANSPORT, "SetNextAVTransportURI", {
        InstanceID: 0,
        NextURI: next.url,
        NextURIMetaData: buildDidlLite({
          url: next.url,
          title: next.title ?? "SevynOS",
          mime: next.mime ?? mimeForUrl(next.url),
          ...next,
        }),
      });
      this.nextUriSupported = true;
      return true;
    } catch {
      this.nextUriSupported = false;
      return false;
    }
  }

  async resume() {
    await this.soap(this.target.avTransportUrl, AV_TRANSPORT, "Play", {
      InstanceID: 0,
      Speed: 1,
    });
  }

  async seek(seconds) {
    await this.soap(this.target.avTransportUrl, AV_TRANSPORT, "Seek", {
      InstanceID: 0,
      Unit: "REL_TIME",
      Target: formatUpnpDuration(seconds),
    });
  }

  async next() {
    if (this.queue?.length > 0) {
      const item = this.queue.shift();
      await this.play(item.url, { ...item, queue: this.queue });
      return item;
    }
    await this.soap(this.target.avTransportUrl, AV_TRANSPORT, "Next", {
      InstanceID: 0,
    });
    return null;
  }

  async previous() {
    await this.soap(this.target.avTransportUrl, AV_TRANSPORT, "Previous", {
      InstanceID: 0,
    });
  }

  async pause() {
    await this.soap(this.target.avTransportUrl, AV_TRANSPORT, "Pause", {
      InstanceID: 0,
    });
  }

  async stop() {
    await this.soap(this.target.avTransportUrl, AV_TRANSPORT, "Stop", {
      InstanceID: 0,
    });
  }

  async setVolume(percent) {
    const level = Math.max(0, Math.min(100, Math.round(percent)));
    await this.soap(this.target.renderingControlUrl, RENDERING_CONTROL, "SetVolume", {
      InstanceID: 0,
      Channel: "Master",
      DesiredVolume: level,
    });
    return level;
  }

  // CurrentTransportState: PLAYING / PAUSED_PLAYBACK / STOPPED / ...
  async transportState() {
    const body = await this.soap(
      this.target.avTransportUrl,
      AV_TRANSPORT,
      "GetTransportInfo",
      { InstanceID: 0 },
    );
    return tagText(body, "CurrentTransportState") || "UNKNOWN";
  }

  async position() {
    const body = await this.soap(
      this.target.avTransportUrl,
      AV_TRANSPORT,
      "GetPositionInfo",
      { InstanceID: 0 },
    );
    return {
      track: Number(tagText(body, "Track") || 0),
      durationSec: parseUpnpDuration(tagText(body, "TrackDuration")),
      positionSec: parseUpnpDuration(tagText(body, "RelTime")),
      uri: tagText(body, "TrackURI") || "",
    };
  }

  async getVolume() {
    const body = await this.soap(
      this.target.renderingControlUrl,
      RENDERING_CONTROL,
      "GetVolume",
      { InstanceID: 0, Channel: "Master" },
    );
    const level = Number(tagText(body, "CurrentVolume"));
    return Number.isFinite(level) ? level : null;
  }

  async setMuted(muted) {
    await this.soap(this.target.renderingControlUrl, RENDERING_CONTROL, "SetMute", {
      InstanceID: 0,
      Channel: "Master",
      DesiredMute: muted ? 1 : 0,
    });
    return Boolean(muted);
  }

  async getMuted() {
    const body = await this.soap(
      this.target.renderingControlUrl,
      RENDERING_CONTROL,
      "GetMute",
      { InstanceID: 0, Channel: "Master" },
    );
    return tagText(body, "CurrentMute") === "1";
  }

  async protocolInfo() {
    const body = await this.soap(
      this.target.connectionManagerUrl,
      CONNECTION_MANAGER,
      "GetProtocolInfo",
      {},
    );
    return parseProtocolInfo(tagText(body, "Sink") || "");
  }

  async status() {
    const [state, position, volume, muted] = await Promise.all([
      this.transportState().catch(() => "UNKNOWN"),
      this.position().catch(() => null),
      this.getVolume().catch(() => null),
      this.getMuted().catch(() => false),
    ]);
    return { state, position, volume, muted, queueLength: this.queue?.length ?? 0 };
  }
}
