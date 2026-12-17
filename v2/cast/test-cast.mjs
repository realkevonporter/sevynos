// Tests for SevynOS casting (v2/cast): parsers, SOAP, Cast framing,
// RTSP negotiation, SRP/TLV8, and castd end to end against a mock
// DLNA renderer. No LAN, no hardware: every transport is a mock or
// loopback. What this cannot prove is in README.md (real HomePod /
// Chromecast / TV behavior on the GF65 LAN).
//
// Run: node v2/cast/test-cast.mjs   (exit 0 on pass)

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  AirPlaySender,
  SrpClient,
  buildAlacSdp,
  decodeTlv8,
  encodeTlv8,
  pairSetupM1,
  pairSetupM3,
  parseFeatures,
  parsePairSetupM2,
  parseRaopTxt,
  parseRtspResponse,
  volumeDb,
} from "./airplay.mjs";
import {
  CastRegistry,
  buildMdnsQuery,
  parseDnsMessage,
  parseTxtRecord,
  targetsFromMdns,
} from "./cast-targets.mjs";
import { CastDaemon, httpRequest, serveUnixSocket } from "./castd.mjs";
import { pairSetup } from "./hap.mjs";
import {
  CastFrameDecoder,
  ChromecastSender,
  NS,
  decodeCastMessage,
  decodeVarint,
  encodeCastMessage,
  encodeVarint,
  frameCastMessage,
  loadPayload,
} from "./chromecast.mjs";
import {
  DlnaSender,
  buildDidlLite,
  buildSoapEnvelope,
  buildSsdpSearch,
  parseDeviceDescription,
  parseSoapFault,
  parseSsdpMessage,
} from "./dlna.mjs";

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log("ok - " + name);
    });
}

// --- DNS packet builder (test-side, mirrors a real announcement) ---

function dnsName(name) {
  const parts = name.split(".").filter(Boolean);
  return Buffer.concat([
    ...parts.map((p) => Buffer.concat([Buffer.from([p.length]), Buffer.from(p)])),
    Buffer.from([0]),
  ]);
}

function dnsRecord(name, type, rdata, ttl = 120) {
  const head = Buffer.alloc(10);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(0x8001, 2); // cache-flush + IN
  head.writeUInt32BE(ttl, 4);
  head.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([dnsName(name), head, rdata]);
}

function txtRdata(pairs) {
  return Buffer.concat(
    pairs.map((s) => Buffer.concat([Buffer.from([s.length]), Buffer.from(s)])),
  );
}

function srvRdata(port, target) {
  const head = Buffer.alloc(6);
  head.writeUInt16BE(port, 4);
  return Buffer.concat([head, dnsName(target)]);
}

function mdnsPacket(records) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8400, 2); // response, authoritative
  header.writeUInt16BE(records.length, 6);
  return Buffer.concat([header, ...records]);
}

function homePodPacket() {
  return mdnsPacket([
    dnsRecord("_airplay._tcp.local", 12, dnsName("Kitchen._airplay._tcp.local")),
    dnsRecord("Kitchen._airplay._tcp.local", 33, srvRdata(7000, "Kitchen.local")),
    dnsRecord(
      "Kitchen._airplay._tcp.local",
      16,
      txtRdata(["model=AudioAccessory5,1", "features=0x445F8A00,0x1C340"]),
    ),
    dnsRecord("_raop._tcp.local", 12, dnsName("AABBCCDDEEFF@Kitchen._raop._tcp.local")),
    dnsRecord(
      "AABBCCDDEEFF@Kitchen._raop._tcp.local",
      33,
      srvRdata(5000, "Kitchen.local"),
    ),
    dnsRecord(
      "AABBCCDDEEFF@Kitchen._raop._tcp.local",
      16,
      txtRdata(["et=0,3,5", "cn=0,1,2,3", "tp=UDP", "am=AudioAccessory5,1"]),
    ),
    dnsRecord("Kitchen.local", 1, Buffer.from([192, 168, 1, 40])),
  ]);
}

// --- mock DLNA renderer ---

function mockRenderer() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.url === "/description.xml") {
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end(
          '<?xml version="1.0"?><root><device>' +
            "<friendlyName>Living Room TV</friendlyName>" +
            "<UDN>uuid:1234</UDN><serviceList>" +
            "<service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>" +
            "<controlURL>/upnp/control/AVTransport</controlURL></service>" +
            "<service><serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType>" +
            "<controlURL>/upnp/control/RenderingControl</controlURL></service>" +
            "</serviceList></device></root>",
        );
        return;
      }
      const action = (req.headers.soapaction ?? "").split("#")[1]?.replace(/"/g, "");
      if (body.includes("bad-uri")) {
        res.writeHead(500, { "Content-Type": "text/xml" });
        res.end(
          "<s:Envelope><s:Body><s:Fault><detail><UPnPError>" +
            "<errorCode>716</errorCode>" +
            "<errorDescription>Resource not found</errorDescription>" +
            "</UPnPError></detail></s:Fault></s:Body></s:Envelope>",
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "text/xml" });
      res.end(
        "<s:Envelope><s:Body><u:" +
          action +
          'Response xmlns:u="urn:x">' +
          (action === "GetTransportInfo"
            ? "<CurrentTransportState>PLAYING</CurrentTransportState>"
            : "") +
          "</u:" +
          action +
          "Response></s:Body></s:Envelope>",
      );
    });
  });
  return { server, calls };
}

const tests = [
  [
    "mdns query builds PTR questions for all three services",
    () => {
      const q = buildMdnsQuery([
        "_airplay._tcp.local",
        "_raop._tcp.local",
        "_googlecast._tcp.local",
      ]);
      assert.equal(q.readUInt16BE(4), 3);
      assert.ok(q.includes(Buffer.from("_airplay")));
      assert.ok(q.includes(Buffer.from("_googlecast")));
    },
  ],

  [
    "mdns announcement parses into merged HomePod target",
    () => {
      const records = parseDnsMessage(homePodPacket());
      const targets = targetsFromMdns(records, 1000);
      assert.equal(targets.length, 2); // _airplay + _raop sightings
      const registry = new CastRegistry();
      for (const t of targets) registry.observe(t, 1000);
      const list = registry.list(1000);
      assert.equal(list.length, 1, "same device merges to one target");
      assert.equal(list[0].name, "Kitchen");
      assert.equal(list[0].kind, "airplay");
      assert.equal(list[0].host, "192.168.1.40");
      assert.equal(list[0].port, 7000, "AirPlay 2 port wins over RAOP");
      assert.deepEqual(list[0].protocols.sort(), ["airplay", "raop"]);
      assert.equal(list[0].txt.model, "AudioAccessory5,1");
      assert.equal(list[0].txt.et, "0,3,5");
    },
  ],

  [
    "chromecast sighting + registry expiry",
    () => {
      const packet = mdnsPacket([
        dnsRecord(
          "_googlecast._tcp.local",
          12,
          dnsName("Chromecast-abc._googlecast._tcp.local"),
        ),
        dnsRecord(
          "Chromecast-abc._googlecast._tcp.local",
          33,
          srvRdata(8009, "cc.local"),
        ),
        dnsRecord(
          "Chromecast-abc._googlecast._tcp.local",
          16,
          txtRdata(["fn=Bedroom TV", "md=Chromecast", "id=abc"]),
        ),
        dnsRecord("cc.local", 1, Buffer.from([192, 168, 1, 41])),
      ]);
      const targets = targetsFromMdns(parseDnsMessage(packet), 0);
      assert.equal(targets[0].kind, "chromecast");
      assert.equal(targets[0].port, 8009);
      const registry = new CastRegistry({ ttlMs: 1000 });
      registry.observe(targets[0], 0);
      assert.equal(registry.list(500).length, 1);
      assert.equal(registry.list(2000).length, 0, "stale target expires");
    },
  ],

  [
    "txt record + raop txt + features parsing",
    () => {
      const txt = parseTxtRecord(txtRdata(["et=0,1", "cn=0,1", "bare"]));
      assert.equal(txt.et, "0,1");
      assert.equal(txt.bare, true);
      const raop = parseRaopTxt({ et: "0,3,5", cn: "0,1,2", tp: "UDP" });
      assert.deepEqual(raop.encryption, [0, 3, 5]);
      assert.deepEqual(raop.codecs, [0, 1, 2]);
      assert.equal(parseFeatures("0x445F8A00,0x1C340"), 0x1c340445f8a00n);
    },
  ],

  [
    "ssdp search + response parsing",
    () => {
      assert.ok(buildSsdpSearch().includes("MediaRenderer"));
      const found = parseSsdpMessage(
        "HTTP/1.1 200 OK\r\nLOCATION: http://192.168.1.50:8080/desc.xml\r\n" +
          "ST: urn:schemas-upnp-org:device:MediaRenderer:1\r\nUSN: uuid:x\r\n\r\n",
      );
      assert.equal(found.location, "http://192.168.1.50:8080/desc.xml");
      assert.equal(parseSsdpMessage("HTTP/1.1 200 OK\r\nST: urn:other\r\n\r\n"), null);
    },
  ],

  [
    "device description + soap envelope + didl + fault",
    () => {
      const desc = parseDeviceDescription(
        "<root><device><friendlyName>TV &amp; Co</friendlyName><UDN>uuid:9</UDN>" +
          "<serviceList><service>" +
          "<serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>" +
          "<controlURL>/ctl/avt</controlURL></service></serviceList>" +
          "</device></root>",
        "http://192.168.1.50:8080/desc.xml",
      );
      assert.equal(desc.name, "TV & Co");
      assert.equal(desc.avTransportUrl, "http://192.168.1.50:8080/ctl/avt");
      const env = buildSoapEnvelope("urn:x", "Play", { InstanceID: 0, Speed: 1 });
      assert.ok(env.includes("<u:Play"));
      assert.ok(env.includes("<Speed>1</Speed>"));
      const didl = buildDidlLite({
        url: "http://h/a.mp3?x=1&y=2",
        title: "A <Song>",
        mime: "audio/mpeg",
      });
      assert.ok(didl.includes("A &lt;Song&gt;"));
      assert.ok(didl.includes("x=1&amp;y=2"));
      assert.deepEqual(
        parseSoapFault(
          "<s:Fault><UPnPError><errorCode>701</errorCode>" +
            "<errorDescription>Transition not available</errorDescription>" +
            "</UPnPError></s:Fault>",
        ),
        { code: "701", description: "Transition not available" },
      );
      assert.equal(parseSoapFault("<ok/>"), null);
    },
  ],

  [
    "dlna sender against mock renderer (play/pause/volume/stop)",
    async () => {
      const { server, calls } = mockRenderer();
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const base = "http://127.0.0.1:" + server.address().port;
      try {
        const daemon = new CastDaemon();
        const target = await daemon.observeDlna(base + "/description.xml");
        assert.equal(target.name, "Living Room TV");
        assert.equal(target.kind, "dlna");
        const sender = new DlnaSender(target, httpRequest);
        await sender.play("http://192.168.1.2:9999/media/tok.mp3", {
          title: "Song",
        });
        assert.equal(await sender.transportState(), "PLAYING");
        await sender.pause();
        assert.equal(await sender.setVolume(150), 100, "volume clamps");
        await sender.stop();
        const actions = calls
          .filter((c) => c.headers.soapaction)
          .map((c) => c.headers.soapaction.split("#")[1].replace(/"/g, ""));
        assert.deepEqual(actions, [
          "SetAVTransportURI",
          "Play",
          "GetTransportInfo",
          "Pause",
          "SetVolume",
          "Stop",
        ]);
        const setUri = calls.find((c) => c.body.includes("SetAVTransportURI"));
        assert.ok(setUri.body.includes("DIDL-Lite"));
        await assert.rejects(
          sender.play("http://h/bad-uri.mp3"),
          /Resource not found \(716\)/,
        );
      } finally {
        server.close();
      }
    },
  ],

  [
    "cast varint + message codec roundtrip",
    () => {
      for (const v of [0, 1, 127, 128, 300, 16384, 2 ** 32]) {
        const enc = encodeVarint(v);
        const dec = decodeVarint(enc, 0);
        assert.equal(Number(dec.value), v);
        assert.equal(dec.end, enc.length);
      }
      const buf = encodeCastMessage({
        sourceId: "sender-0",
        destinationId: "receiver-0",
        namespace: NS.receiver,
        payloadUtf8: '{"type":"LAUNCH"}',
      });
      const msg = decodeCastMessage(buf);
      assert.equal(msg.sourceId, "sender-0");
      assert.equal(msg.destinationId, "receiver-0");
      assert.equal(msg.namespace, NS.receiver);
      assert.equal(msg.payloadUtf8, '{"type":"LAUNCH"}');
      assert.equal(msg.protocolVersion, 0);
    },
  ],

  [
    "cast framing splits coalesced + partial frames",
    () => {
      const a = frameCastMessage(
        encodeCastMessage({
          sourceId: "s",
          destinationId: "d",
          namespace: NS.media,
          payloadUtf8: "{}",
        }),
      );
      const decoder = new CastFrameDecoder();
      assert.equal(decoder.push(a.subarray(0, 3)).length, 0);
      const out = decoder.push(Buffer.concat([a.subarray(3), a]));
      assert.equal(out.length, 2);
      assert.equal(out[0].namespace, NS.media);
    },
  ],

  [
    "chromecast session flow against scripted transport",
    async () => {
      const sent = [];
      let onData = null;
      const reply = (namespace, payload, sourceId = "receiver-0") => {
        const framed = frameCastMessage(
          encodeCastMessage({
            sourceId,
            destinationId: "sender-0",
            namespace,
            payloadUtf8: JSON.stringify(payload),
          }),
        );
        queueMicrotask(() => onData(framed));
      };
      const connect = async () => ({
        send: (buf) => {
          const msg = decodeCastMessage(buf.subarray(4));
          const payload = JSON.parse(msg.payloadUtf8);
          sent.push({ dest: msg.destinationId, ns: msg.namespace, payload });
          if (payload.type === "LAUNCH") {
            reply(NS.receiver, {
              type: "RECEIVER_STATUS",
              status: { applications: [{ transportId: "transport-1" }] },
            });
          }
          if (payload.type === "LOAD") {
            reply(
              NS.media,
              { type: "MEDIA_STATUS", status: [{ mediaSessionId: 7 }] },
              "transport-1",
            );
          }
          if (payload.type === "PING") assert.fail("sender must not ping");
        },
        onData: (cb) => (onData = cb),
        close: () => {},
      });
      const sender = new ChromecastSender(
        { name: "Bedroom TV", host: "192.168.1.41", port: 8009 },
        connect,
      );
      await sender.play("http://192.168.1.2:9999/media/tok.mp3", {
        title: "Song",
      });
      assert.equal(sender.mediaSessionId, 7);
      await sender.pause();
      assert.equal(await sender.setVolume(40), 40);
      await sender.stop();
      const types = sent.map((s) => s.payload.type);
      assert.deepEqual(types, [
        "CONNECT",
        "LAUNCH",
        "CONNECT",
        "LOAD",
        "PAUSE",
        "SET_VOLUME",
        "STOP",
      ]);
      const load = sent.find((s) => s.payload.type === "LOAD");
      assert.equal(load.dest, "transport-1");
      assert.equal(load.payload.media.contentType, "audio/mpeg");
      assert.equal(load.payload.media.metadata.title, "Song");
      assert.equal(loadPayload(1, "http://h/x.flac").media.contentType, "audio/flac");
      sender.close();
    },
  ],

  [
    "airplay capability gates are honest",
    async () => {
      const homepod = new AirPlaySender(
        {
          name: "Kitchen",
          kind: "airplay",
          host: "192.168.1.40",
          port: 7000,
          protocols: ["airplay", "raop"],
          txt: { model: "AudioAccessory5,1" },
        },
        { httpRequest: async () => ({ status: 200, body: "" }) },
      );
      // Full build: HomePod routes to the AirPlay 2 sender.
      assert.equal(homepod.capability().canPlay, true);
      assert.equal(homepod.capability().via, "airplay2");
      const encrypted = new AirPlaySender(
        {
          name: "AirPort",
          kind: "airplay",
          host: "192.168.1.42",
          port: 5000,
          protocols: ["raop"],
          txt: { et: "1", cn: "0,1" },
        },
        {},
      );
      // et=1 (RSA/AES) is supported now.
      assert.equal(encrypted.capability().via, "raop");
      assert.equal(encrypted.capability().encryption, 1);
      const raopOnly = new AirPlaySender(
        {
          name: "Speaker",
          kind: "airplay",
          host: "192.168.1.43",
          port: 5000,
          protocols: ["raop"],
          txt: { et: "0", cn: "0,1" },
        },
        {},
      );
      assert.equal(raopOnly.capability().via, "raop");
      assert.equal(raopOnly.capability().encryption, 0);
      const fairplayOnly = new AirPlaySender(
        {
          name: "FairPlay Speaker",
          kind: "airplay",
          host: "192.168.1.45",
          port: 5000,
          protocols: ["raop"],
          txt: { et: "3,5", cn: "0,1" },
        },
        {},
      );
      assert.equal(fairplayOnly.capability().code, "unsupported-encryption");
    },
  ],

  [
    "airplay /play URL path posts plist",
    async () => {
      const calls = [];
      const sender = new AirPlaySender(
        {
          name: "Apple TV",
          kind: "airplay",
          host: "192.168.1.44",
          port: 7000,
          protocols: ["airplay"],
          txt: { model: "AppleTV6,2" },
        },
        {
          httpRequest: async (req) => {
            calls.push(req);
            return { status: 200, body: "" };
          },
        },
      );
      await sender.play("http://192.168.1.2/media/tok.mp4");
      assert.ok(calls[0].url.endsWith("/play"));
      assert.ok(calls[0].body.includes("Content-Location"));
      await sender.stop();
      assert.ok(calls[1].url.endsWith("/stop"));
    },
  ],

  [
    "raop rtsp negotiation against mock receiver",
    async () => {
      const requests = [];
      const rtspConnect = async () => ({
        id: "",
        send: async (text) => {
          requests.push(text);
          const method = text.split(" ")[0];
          if (method === "SETUP") {
            return (
              "RTSP/1.0 200 OK\r\nCSeq: 3\r\nSession: 42\r\n" +
              "Transport: RTP/AVP/UDP;unicast;mode=record;" +
              "server_port=6000;control_port=6001;timing_port=6002\r\n\r\n"
            );
          }
          return "RTSP/1.0 200 OK\r\nCSeq: 1\r\n\r\n";
        },
        close: () => {},
      });
      const sender = new AirPlaySender(
        {
          name: "Speaker",
          kind: "airplay",
          host: "192.168.1.43",
          port: 5000,
          protocols: ["raop"],
          txt: { et: "0", cn: "0,1", ch: "2" },
        },
        { rtspConnect, localIp: "192.168.1.2" },
      );
      const negotiated = await sender.negotiateRaop();
      assert.equal(negotiated.sessionId, "42");
      assert.equal(negotiated.serverPort, 6000);
      assert.deepEqual(
        requests.map((r) => r.split(" ")[0]),
        ["OPTIONS", "ANNOUNCE", "SETUP", "RECORD"],
      );
      assert.ok(requests[1].includes("AppleLossless"));
      assert.equal(await sender.setVolume(50), 50);
      assert.ok(requests[4].includes("volume: -15.00"));
      assert.equal(volumeDb(0), -144);
      assert.equal(volumeDb(100), 0);
      assert.ok(buildAlacSdp({ sessionId: "1", localIp: "1.2.3.4" }).includes("44100"));
      assert.equal(
        parseRtspResponse("RTSP/1.0 200 OK\r\nSession: 9\r\n\r\n").headers.session,
        "9",
      );
    },
  ],

  [
    "tlv8 codec incl. >255 byte values",
    () => {
      const big = crypto.randomBytes(600);
      const encoded = encodeTlv8([
        [0x06, 1],
        [0x03, big],
      ]);
      const decoded = decodeTlv8(encoded);
      assert.equal(decoded.get(0x06)[0], 1);
      assert.ok(decoded.get(0x03).equals(big));
      const m1 = decodeTlv8(pairSetupM1());
      assert.equal(m1.get(0x06)[0], 1);
      assert.equal(m1.get(0x00)[0], 0);
    },
  ],

  [
    "srp-6a client completes handshake vs independent server math",
    () => {
      // Server side written from RFC 5054 here in the test: verifier
      // v = g^x, B = k*v + g^b, S = (A * v^u)^b, M2 = H(A|M1|K).
      const srp = new SrpClient({ password: "123-45-678", privateKey: 123456789n });
      const { n, g } = srp.group;
      const pad = (v) => srp.pad(v);
      const H = (...parts) => srp.digest(...parts);
      const salt = crypto.randomBytes(16);
      const x = BigInt(
        "0x" + H(salt, H(Buffer.from("Pair-Setup:123-45-678"))).toString("hex"),
      );
      const modPow = (b, e) => {
        let r = 1n;
        let base = b % n;
        while (e > 0n) {
          if (e & 1n) r = (r * base) % n;
          base = (base * base) % n;
          e >>= 1n;
        }
        return r;
      };
      const v = modPow(g, x);
      const b = 987654321n;
      const k = srp.multiplier();
      const B = (k * v + modPow(g, b)) % n;
      const m2Body = Buffer.concat([
        Buffer.from([0x06, 1, 2]),
        Buffer.from([0x02, salt.length]),
        salt,
        // public key TLV in 255-byte chunks
        (() => {
          const key = pad(B);
          const chunks = [];
          for (let off = 0; off < key.length; off += 255) {
            const s = key.subarray(off, off + 255);
            chunks.push(Buffer.from([0x03, s.length]), s);
          }
          return Buffer.concat(chunks);
        })(),
      ]);
      const parsed = parsePairSetupM2(m2Body);
      const { body, sessionKey, verifyM2 } = pairSetupM3(
        srp,
        parsed.salt,
        parsed.serverPublicKey,
      );
      const m3 = decodeTlv8(body);
      assert.equal(m3.get(0x06)[0], 3);
      assert.ok(m3.get(0x03).equals(srp.publicKey));
      const A = BigInt("0x" + srp.publicKey.toString("hex"));
      const u = BigInt("0x" + H(pad(A), pad(B)).toString("hex"));
      const S = modPow((A * modPow(v, u)) % n, b);
      const minimal = (val) => {
        const hex = val.toString(16);
        return Buffer.from(hex.length % 2 ? "0" + hex : hex, "hex");
      };
      const K = H(minimal(S));
      assert.ok(sessionKey.equals(K), "client and server derive same K");
      const m2 = H(minimal(A), m3.get(0x04), K);
      assert.ok(verifyM2(m2), "M2 proof verifies");
      assert.ok(!verifyM2(crypto.randomBytes(64)));
    },
  ],

  [
    "srp proof/session key match independent srptools-style vector",
    () => {
      // Fixed a/b/salt, PIN 3939. Expected K/M1/M2 computed with
      // an independent Python implementation of the srptools
      // formulas (minimal-byte g/A/B/S in proofs and K; PAD only
      // for k and u). The padded-g variant the GF65 HomePod
      // refused (TLV error 2 at M4) produces different bytes.
      const srp = new SrpClient({ password: "3939", privateKey: 123456789n });
      const salt = Buffer.from("00112233445566778899aabbccddeeff", "hex");
      const B = Buffer.from(
        "1e3d6d92b2aca616da364c960065184d479f5787abebd228e1fff8717edb5a95e92d4d43a155f335ebaa15caba9646eca7e1da9c0efa8f9ab68754a0f921aa5968a2eed4723d92091bd960d542ddcc78ee8ccf12ee1bff95e311d7da7c24d77265e9f83044df7311110bce56d716ad83b072ac6a183061cebca7ca6a93b76e79459d43f9f1210ac6f3c879ab42a280661372e848e1469de22b1588397dc3bdf9fba4e701c2e40a959391752e426685dbc24462130df61877e9f736ff070e9b6e6364fb16a08bd37b7758c2380507cec6c3ade5f6757d316931abc55142d58f3f1f3bd9589c6dbab4cce4cd36d2f92019d390e54a14ecb2e4ff6cd65a165f3a2c54c6c9104c4822bb6d4c7a1491a629d930a65301b1d58a8497cafa62b4654926ea11f0914441e642b66f7661e974553eda53a53467a3be02e4b84840fa0bbca6c69a7307b2b82436196574b00daa690a6d791cb1f96012751647cf192b07fee8e5a3cf22638c136eb6196a20730f992ba3f2d914df85338145584642c45acb8e",
        "hex",
      );
      const { proof, sessionKey, verifyM2 } = srp.respond(salt, B);
      assert.equal(
        sessionKey.toString("hex"),
        "09fea6863708fbcaac065d57c8539723d0547f0b1db95d75ab4d817e875fa6714061ec074c346a2cc29b8989d09735880e687708386e53960ce368572cc97f90",
      );
      assert.equal(
        proof.toString("hex"),
        "cf20ef70790de72285c190ee58960b65eaf1faa4f41e8cef2b7f33b692e47dcdf9d0ce06a50356886f44c008218b96bd23767dc3c1a4559f44c5363c135cf420",
      );
      assert.ok(
        verifyM2(
          Buffer.from(
            "7476a6f304c1553ff8775f3b8087daaf9f28e61bd8f874075e59849927299faa1d20fbfb576905f4bdf871ccc3d70294df2473ceaad599c03e73565bf746cd07",
            "hex",
          ),
        ),
      );
    },
  ],

  [
    "pair-setup error 2 wording: transient is not wrong PIN",
    async () => {
      const refuse = async () =>
        encodeTlv8([
          [0x06, 2],
          [0x07, 2],
        ]);
      await assert.rejects(
        pairSetup(refuse, { transient: true }),
        /transient pairing authentication failed.*anyone on the same network/s,
      );
      await assert.rejects(
        pairSetup(refuse, { pin: "1234" }),
        /authentication failed \(wrong PIN\)/,
      );
    },
  ],

  [
    "castd end to end: list/play local file/volume/stop over socket",
    async () => {
      const { server: renderer, calls } = mockRenderer();
      await new Promise((r) => renderer.listen(0, "127.0.0.1", r));
      const base = "http://127.0.0.1:" + renderer.address().port;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sevyn-cast-"));
      const song = path.join(dir, "song.mp3");
      fs.writeFileSync(song, Buffer.alloc(4096, 7));
      const sockPath = path.join(dir, "cast.sock");
      const daemon = new CastDaemon();
      await daemon.observeDlna(base + "/description.xml");
      const server = serveUnixSocket(daemon, sockPath, () => {});
      const rpc = (line) =>
        new Promise((resolve, reject) => {
          const conn = net.connect(sockPath);
          let buf = "";
          conn.setEncoding("utf8");
          conn.once("error", reject);
          conn.once("connect", () => conn.write(line + "\n"));
          conn.on("data", (c) => {
            buf += c;
            if (buf.includes("\n")) {
              conn.destroy();
              resolve(JSON.parse(buf.split("\n")[0]));
            }
          });
        });
      try {
        const list = await rpc("LIST");
        assert.equal(list.ok, true);
        assert.equal(list.targets.length, 1);
        const id = list.targets[0].id;
        const played = await rpc("PLAY " + id + " " + song);
        assert.equal(played.ok, true, JSON.stringify(played));
        assert.equal(played.casting.name, "Living Room TV");
        // The renderer was handed a media-server URL; fetch it back
        // (with a Range, like a renderer probing) to prove serving.
        const setUri = calls.find((c) => c.body.includes("SetAVTransportURI"));
        // Daemon hands out the LAN IP (correct on device); in the
        // sandbox that address is proxied, so fetch via loopback.
        const url = setUri.body
          .match(/http:\/\/[^<"]+\.mp3/)[0]
          .replace(/http:\/\/[^:/]+/, "http://127.0.0.1");
        const fetched = await new Promise((resolve, reject) => {
          http
            .get(url, { headers: { Range: "bytes=0-99" } }, (res) => {
              const chunks = [];
              res.on("data", (c) => chunks.push(c));
              res.on("end", () =>
                resolve({ status: res.statusCode, len: Buffer.concat(chunks).length }),
              );
            })
            .on("error", reject);
        });
        assert.equal(fetched.status, 206);
        assert.equal(fetched.len, 100);
        assert.equal((await rpc("VOLUME 30")).ok, true);
        assert.equal((await rpc("PAUSE")).ok, true);
        assert.equal((await rpc("STOP")).casting, null);
        const missing = await rpc("PLAY dlna:nope@127.0.0.1 " + song);
        assert.equal(missing.ok, false);
        assert.equal(missing.code, "not-found");
        assert.equal((await rpc("VOLUME loud")).code, "bad-argument");
        assert.equal((await rpc("BOGUS")).ok, false);
      } finally {
        server.close();
        daemon.mediaServer.close();
        renderer.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  ],

  [
    "castd PLAY with no source uses audiod current track",
    async () => {
      const { server: renderer } = mockRenderer();
      await new Promise((r) => renderer.listen(0, "127.0.0.1", r));
      const base = "http://127.0.0.1:" + renderer.address().port;
      try {
        const daemon = new CastDaemon({
          audiodSource: async () => "https://music.example/stream/jazz",
        });
        const target = await daemon.observeDlna(base + "/description.xml");
        const reply = await daemon.handleLine("PLAY " + target.id);
        assert.equal(reply.ok, true, JSON.stringify(reply));
        assert.equal(reply.casting.source, "https://music.example/stream/jazz");
        await daemon.handleLine("STOP");
      } finally {
        renderer.close();
      }
    },
  ],
];

for (const [name, fn] of tests) await ok(name, fn);
console.log(passed + "/" + tests.length + " cast tests passed");
