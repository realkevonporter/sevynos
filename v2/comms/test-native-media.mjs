// SevynOS v2 — native media proof (no Chromium anywhere).
//
// Proves the native LiveKit path end to end against a REAL
// livekit-server (the exact version prod runs, v1.13.10 — see
// harness/livekit-server.mjs), with no browser, no bridge page,
// no getUserMedia:
//
//   1. Two @livekit/rtc-node Rooms (alice + bob) connect to the
//      local server with JWTs minted in-test (HS256, the same
//      claims lk-jwt-service's AccessToken produces).
//   2. Alice publishes a 48 kHz sine-wave AudioSource; bob
//      subscribes and asserts real PCM frames arrive (RMS in the
//      sine's band — proves media flows, not just signaling).
//   3. Alice publishes a synthetic RGBA VideoSource; bob
//      subscribes and asserts frames arrive at 640x360 with the
//      published colour, and that frame.convert(RGBA) works (the
//      native module's remote-video SHM writer depends on it).
//   4. The NativeMedia module itself loads and reports "none"
//      with no call live (smoke — the commsd integration is
//      proven in-guest by m10-check, where audiod + camd exist).
//
// If this passes and the GF65 native call still fails, the fault
// is the device environment (network/ICE/UDP), not the client or
// the SFU.
//
// UDP-BLOCKED ENVIRONMENTS (this sandbox): the sandbox blocks
// every UDP send, loopback included, so ICE can never connect
// and Room.connect itself times out waiting for the peer
// connection. The test detects that up front (same probe as
// test-commsd's udpBlocked) and runs the signal-plane variant
// instead: both rooms attempt to connect and must fail with the
// peer-connection timeout — NOT a signal/auth failure — which
// proves the JWTs were accepted and the signal join succeeded
// (a bad token or URL fails fast at the signal step with a
// different error). The full media legs run on the CI host
// (m10-check step 0, KVM, UDP works) and in-guest.
//
// JWT minting is hand-rolled HS256 here (node:crypto, ~20 lines)
// on purpose: the CI host's step-0 node_modules is installed with
// `npm ci --omit=dev`, so the livekit-server-sdk devDependency
// is not present when this gate runs. The claims mirror
// AccessToken exactly (iss = api key, sub = identity, video
// grant with roomJoin + room + canPublish + canSubscribe).
//
// The server is loopback-only, so no proxy may ever be involved:
// the rtc-node FFI engine honours HTTP_PROXY/ALL_PROXY but not
// no_proxy, so the test scrubs the proxy variables for its own
// process (the sandbox sets them; CI has none).
//
// Usage:
//   LIVEKIT_SERVER_CACHE=/path/to/cache node test-native-media.mjs
// (the cache dir holds the pinned livekit-server tarball; without
// it the helper downloads the 19 MB release asset from GitHub.)

import crypto from "node:crypto";
import dgram from "node:dgram";
import {
  Room,
  RoomEvent,
  AudioSource,
  AudioFrame,
  AudioStream,
  LocalAudioTrack,
  LocalVideoTrack,
  VideoSource,
  VideoFrame,
  VideoBufferType,
  VideoStream,
  TrackSource,
  TrackKind,
} from "@livekit/rtc-node";
import {
  startLiveKitServer,
  LIVEKIT_API_KEY,
  LIVEKIT_API_SECRET,
} from "./harness/livekit-server.mjs";
import { NativeMedia } from "./native-media.mjs";

const ROOM = "native-media-test";
const SINE_HZ = 440;
const SINE_AMP = 12000;
const VIDEO_W = 640;
const VIDEO_H = 360;
const VIDEO_RGB = [200, 30, 30]; // solid red frame, centre pixel asserted

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

function b64url(buf) {
  return Buffer.from(buf)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/* Mint a LiveKit JWT the way lk-jwt-service does (HS256, api key
 * as issuer, video grant). livekit-server --dev validates against
 * the well-known dev key/secret. */
function mintJwt(identity) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    iss: LIVEKIT_API_KEY,
    sub: identity,
    jti: crypto.randomBytes(16).toString("hex"),
    exp: now + 3600,
    nbf: now - 60,
    video: {
      roomJoin: true,
      room: ROOM,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
      canUpdateOwnMetadata: true,
    },
  };
  const parts = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = crypto.createHmac("sha256", LIVEKIT_API_SECRET).update(parts).digest();
  return `${parts}.${b64url(sig)}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Loopback-only server: scrub proxy vars for this process (the
// FFI engine honours them but not no_proxy).
for (const v of [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
]) {
  delete process.env[v];
}

// Same probe as test-commsd: a UDP send that errors (or never
// lands) means ICE can never connect in this environment.
async function udpBlocked() {
  return new Promise((resolve) => {
    const server = dgram.createSocket("udp4");
    server.on("error", () => resolve(true));
    server.bind(0, "127.0.0.1", () => {
      const port = server.address().port;
      const client = dgram.createSocket("udp4");
      client.send("ping", port, "127.0.0.1", (err) => {
        client.close();
        server.close();
        resolve(!!err);
      });
    });
    setTimeout(() => {
      try {
        server.close();
      } catch {
        /* already closed */
      }
      resolve(true);
    }, 3000).unref?.();
  });
}

async function main() {
  // -- 0. NativeMedia module smoke -------------------------------------
  {
    const nm = new NativeMedia({ log: () => {} });
    check("native-media: module loads, mediaState none", nm.mediaState() === "none");
    check(
      "native-media: getTimings null before any join",
      (await nm.getTimings()) === null,
    );
    const raw = await nm.rawMediaState();
    check(
      "native-media: rawMediaState none with no call",
      raw.connectionState === "none" && raw.framesReceived === 0,
      JSON.stringify(raw),
    );
    await nm.close();
    check("native-media: close with no call is a no-op", true);
  }

  // -- 1. Real server + two rooms ---------------------------------------
  const server = await startLiveKitServer();
  console.log(`livekit-server up at ${server.url}`);
  const alice = new Room();
  const bob = new Room();

  // -- 1b. UDP-blocked environment: signal-plane proof only ------------
  // Room.connect waits for the peer connection, which needs UDP.
  // With UDP blocked both connects must fail with the peer-
  // connection timeout — a signal or auth failure is a REAL bug
  // (bad JWT, bad URL, server not answering) and fails the test.
  if (await udpBlocked()) {
    console.log(
      "SKIP media legs — this environment blocks UDP sends (sandbox); signal-plane proof only, full media runs in the m10-check gate",
    );
    const results = await Promise.allSettled([
      alice.connect(server.url, mintJwt("alice")),
      bob.connect(server.url, mintJwt("bob")),
    ]);
    for (const [name, r] of [
      ["alice", results[0]],
      ["bob", results[1]],
    ]) {
      const msg =
        r.status === "rejected" ? String(r.reason?.message || r.reason) : "connected";
      check(
        `signal: ${name} connect fails at ICE only (JWT + signal join accepted)`,
        r.status === "rejected" && /pc_connection|timed out/i.test(msg),
        msg.slice(0, 120),
      );
    }
    await alice.disconnect().catch(() => {});
    await bob.disconnect().catch(() => {});
    await server.stop();
    console.log(
      failures === 0
        ? "NATIVE MEDIA HARNESS: ALL PASS (signal-plane only; UDP blocked here)"
        : `NATIVE MEDIA HARNESS: ${failures} FAILURES`,
    );
    process.exit(failures === 0 ? 0 : 1);
  }

  let audioPump = null;
  let videoPump = null;
  try {
    const t0 = Date.now();
    await alice.connect(server.url, mintJwt("alice"));
    await bob.connect(server.url, mintJwt("bob"));
    check("rooms: alice + bob connect to the real server", true, `${Date.now() - t0} ms`);

    // -- 2. Audio: alice publishes a sine, bob must hear it -------------
    const audioSource = new AudioSource(48000, 1);
    const audioTrack = LocalAudioTrack.createAudioTrack("sine", audioSource);
    const audioPub = await alice.localParticipant.publishTrack(audioTrack, {
      source: TrackSource.SOURCE_MICROPHONE,
    });
    check(
      "audio: alice publishes the sine track",
      !!audioPub?.sid,
      `sid=${audioPub?.sid}`,
    );

    let phase = 0;
    const sineChunk = () => {
      const samples = new Int16Array(480);
      for (let i = 0; i < 480; i++) {
        samples[i] = Math.round(
          SINE_AMP * Math.sin((2 * Math.PI * SINE_HZ * phase) / 48000),
        );
        phase++;
      }
      return new AudioFrame(samples, 48000, 1, 480);
    };
    audioPump = setInterval(() => {
      void audioSource.captureFrame(sineChunk()).catch(() => {});
    }, 10);

    const bobAudio = new Promise((resolve, reject) => {
      const frames = [];
      const timer = setTimeout(() => reject(new Error("no audio frames in 15 s")), 15000);
      bob.once(RoomEvent.TrackSubscribed, (track) => {
        if (track.kind !== TrackKind.KIND_AUDIO) return;
        const stream = new AudioStream(track, {
          sampleRate: 48000,
          numChannels: 1,
          frameSizeMs: 10,
        });
        void (async () => {
          try {
            for await (const frame of stream) {
              frames.push(frame.data);
              if (frames.length >= 100) {
                clearTimeout(timer);
                resolve(frames);
                break;
              }
            }
          } catch (e) {
            clearTimeout(timer);
            reject(e);
          }
        })();
      });
    });
    const audioFrames = await bobAudio;
    let sumSq = 0;
    let count = 0;
    let peak = 0;
    for (const f of audioFrames) {
      for (let i = 0; i < f.length; i++) {
        const v = f[i];
        sumSq += v * v;
        count++;
        if (Math.abs(v) > peak) peak = Math.abs(v);
      }
    }
    const rms = Math.sqrt(sumSq / Math.max(1, count));
    // A 440 Hz sine at amplitude 12000 has RMS ~8485; Opus is
    // lossy, so the band is wide — but silence (RMS 0) and
    // garbage (RMS far off) both fail.
    check(
      "audio: bob receives real PCM frames (sine RMS in band)",
      audioFrames.length >= 40 && rms >= 3000 && rms <= 13000 && peak > 4000,
      `frames=${audioFrames.length} samples=${count} rms=${Math.round(rms)} peak=${peak}`,
    );

    // -- 3. Video: alice publishes a solid frame, bob must see it -------
    const videoSource = new VideoSource(VIDEO_W, VIDEO_H);
    const videoTrack = LocalVideoTrack.createVideoTrack("solid", videoSource);
    const videoPub = await alice.localParticipant.publishTrack(videoTrack, {
      source: TrackSource.SOURCE_CAMERA,
    });
    check(
      "video: alice publishes the solid frame track",
      !!videoPub?.sid,
      `sid=${videoPub?.sid}`,
    );

    const solid = new Uint8Array(VIDEO_W * VIDEO_H * 4);
    for (let i = 0; i < VIDEO_W * VIDEO_H; i++) {
      solid[i * 4] = VIDEO_RGB[0];
      solid[i * 4 + 1] = VIDEO_RGB[1];
      solid[i * 4 + 2] = VIDEO_RGB[2];
      solid[i * 4 + 3] = 255;
    }
    videoPump = setInterval(() => {
      const vf = new VideoFrame(solid, VIDEO_W, VIDEO_H, VideoBufferType.RGBA);
      videoSource.captureFrame(vf, BigInt(Math.round(performance.now() * 1000)));
    }, 100);

    const bobVideo = new Promise((resolve, reject) => {
      const frames = [];
      const timer = setTimeout(() => reject(new Error("no video frames in 20 s")), 20000);
      bob.once(RoomEvent.TrackSubscribed, (track) => {
        if (track.kind !== TrackKind.KIND_VIDEO) return;
        const stream = new VideoStream(track);
        void (async () => {
          try {
            for await (const { frame } of stream) {
              frames.push(frame);
              if (frames.length >= 5) {
                clearTimeout(timer);
                resolve(frames);
                break;
              }
            }
          } catch (e) {
            clearTimeout(timer);
            reject(e);
          }
        })();
      });
    });
    const videoFrames = await bobVideo;
    const first = videoFrames[0];
    const rgba = first.convert(VideoBufferType.RGBA);
    const cx = Math.floor(VIDEO_W / 2);
    const cy = Math.floor(VIDEO_H / 2);
    const off = (cy * VIDEO_W + cx) * 4;
    const centre = [rgba.data[off], rgba.data[off + 1], rgba.data[off + 2]];
    const colourOk = centre.every((v, i) => Math.abs(v - VIDEO_RGB[i]) <= 25);
    check(
      "video: bob receives 640x360 frames with the published colour",
      videoFrames.length >= 5 &&
        videoFrames.every((f) => f.width === VIDEO_W && f.height === VIDEO_H) &&
        colourOk,
      `frames=${videoFrames.length} centre=${centre.join(",")} want=${VIDEO_RGB.join(",")}`,
    );
    check(
      "video: frame.convert(RGBA) works (remote-video SHM writer depends on it)",
      rgba.width === VIDEO_W &&
        rgba.height === VIDEO_H &&
        rgba.data.length === VIDEO_W * VIDEO_H * 4,
      `${rgba.width}x${rgba.height}`,
    );
  } finally {
    if (audioPump) clearInterval(audioPump);
    if (videoPump) clearInterval(videoPump);
    await alice.disconnect().catch(() => {});
    await bob.disconnect().catch(() => {});
    await server.stop();
  }

  console.log(
    failures === 0
      ? "NATIVE MEDIA HARNESS: ALL PASS"
      : `NATIVE MEDIA HARNESS: ${failures} FAILURES`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("HARNESS CRASH", e);
  process.exit(1);
});
