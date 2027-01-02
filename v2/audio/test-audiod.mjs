// SevynOS v2 — audiod host harness (CI proof without audio hardware).
//
// Spawns sevyn-audiod against the ALSA null PCM device (no sound card
// needed — playback is paced to real time, so position advances at 1x)
// and drives it over its Unix socket:
//   status/plays all 7 test WAVs + mp3/flac/ogg/m4a/aac fixtures, pause/resume
//   freeze + resume position, seek (valid + out-of-range + garbage),
//   volume (valid + clamped edges + garbage), bad calls while idle,
//   MP3 stream playback against a local chunked/paced HTTP server
//   (redirect, pause/resume, seek refusal, 404, finite body,
//   drop-and-reconnect),
//   SCAN with real probed durations, live mic capture (MICSTART —
//   SHM ring seq discipline + real-time frame flow) and live
//   RECORD/RECORDSTOP to a WAV file on the null capture device
//   (silent samples, real frame flow, finalized header),
//   DJ engine (two decks, crossfader/EQ/filter/FX/pads, broadcast
//   PCM chunk POSTs to a local live-session endpoint),
//   remote-audio playout (LIVESTART — a JS writer feeds sine chunks
//   into the ring the way commsd will, and the daemon consumes
//   them), and a clean SHUTDOWN.
// What it CAN prove: the daemon answers, decodes all six formats,
// position is real (advances, freezes on pause, moves on seek),
// every bad call returns a clean {ok:false, code} and the daemon
// stays up; the mic ring publishes complete 10 ms chunks at
// ~real time and the live thread consumes real ring chunks
// (liveFrames) instead of silence. What it CANNOT prove: audible
// output on real hardware — only the GF65 (HDA device "default")
// proves sound comes out, and only a real mic proves the capture
// samples are non-zero (the null PCM returns silence).
//
// Usage:
//   SEVYN_AUDIOD_BIN=/path/to/sevyn-audiod node test-audiod.mjs
//   (default binary: v2/build/sevyn-audiod — CI sets SEVYN_AUDIOD_BIN
//   to the binary it just compiled)
//   SEVYN_AUDIO_TEST_MEDIA=/path/to/audio (default
//   ~/workspace/sevynos-test-media/audio — falls back to the
//   fixtures dir for every check when the 7 WAVs are absent)
// Exit 0 = full pass. Prints PASS/FAIL per assertion.

import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN =
  process.env.SEVYN_AUDIOD_BIN || path.join(HERE, "..", "build", "sevyn-audiod");
const SOCK = process.env.SEVYN_AUDIOD_SOCK || "/tmp/sevyn-audiod-test.sock";
const MEDIA =
  process.env.SEVYN_AUDIO_TEST_MEDIA ||
  path.join(
    process.env.HOME || "/home/hatch",
    "workspace",
    "sevynos-test-media",
    "audio",
  );
const FIXTURES = path.join(HERE, "test", "fixtures");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
}
function approx(name, got, want, tol) {
  check(name, Math.abs(got - want) <= tol, `got ${got}, want ${want} ± ${tol}`);
}

let client = null;
let buf = "";
let waiters = [];
function onData(chunk) {
  buf += chunk.toString("utf8");
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const w = waiters.shift();
    if (w) w(JSON.parse(line));
  }
}
function cmd(line) {
  return new Promise((resolve) => {
    waiters.push(resolve);
    client.write(line + "\n");
  });
}

const trackDurations = {
  "01-sunrise-acoustic.wav": 21.5,
  "02-midnight-jazz.wav": 25.5,
  "03-ocean-breeze.wav": 24.833,
  "04-city-lights.wav": 27.75,
  "05-forest-dawn.wav": 22.833,
  "06-desert-drive.wav": 22.929,
  "07-starlight-lullaby.wav": 29.5,
};

async function main() {
  const bin = await fs.stat(BIN).catch(() => null);
  if (!bin) {
    console.log(`SKIP audiod harness: binary not found at ${BIN} (build it first)`);
    process.exit(0);
  }
  await fs.rm(SOCK, { force: true });

  const proc = spawn(BIN, ["--socket", SOCK, "--device", "null"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      SEVYN_ART_CACHE_DIR:
        process.env.SEVYN_ART_CACHE_DIR ||
        path.join(path.dirname(SOCK), "sevyn-art-cache"),
      SEVYN_DJ_STATE_DIR: path.join(path.dirname(SOCK), "sevyn-dj-state"),
    },
  });
  let stderr = "";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (c) => {
    stderr += c;
  });
  const exited = new Promise((r) => proc.once("close", (code) => r(code)));

  // Wait for the socket to appear.
  let connected = false;
  for (let i = 0; i < 50 && !connected; i++) {
    await sleep(100);
    try {
      await fs.stat(SOCK);
      connected = true;
    } catch {
      /* not yet */
    }
  }
  check("audiod: socket appears", connected);
  if (!connected) {
    console.log(stderr);
    process.kill(proc.pid, "SIGKILL");
    process.exit(1);
  }
  client = net.connect(SOCK);
  client.on("data", onData);
  await new Promise((r) => client.once("connect", r));

  // --- idle state + bad calls before anything plays -------------------
  let s = await cmd("STATUS");
  check("status: idle, available on null device", s.ok && !s.playing && s.available);
  check("status: volume starts at 100", s.volume === 100);
  check(
    "status: mixer readback fields present (null device: cached level, not muted)",
    typeof s.mixerVolume === "number" && s.mixerMuted === false,
    `mixerVolume ${s.mixerVolume}, mixerMuted ${s.mixerMuted}`,
  );

  const idlePause = await cmd("PAUSE");
  check("pause while idle: clean idle error", !idlePause.ok && idlePause.code === "idle");
  const idleResume = await cmd("RESUME");
  check(
    "resume while idle: clean idle error",
    !idleResume.ok && idleResume.code === "idle",
  );
  const idleSeek = await cmd("SEEK 5");
  check("seek while idle: clean idle error", !idleSeek.ok && idleSeek.code === "idle");
  const idleStop = await cmd("STOP");
  check("stop while idle: ok, stays idle", idleStop.ok && !idleStop.playing);
  const unknown = await cmd("FROBNICATE");
  check(
    "unknown command: clean bad-argument",
    !unknown.ok && unknown.code === "bad-argument",
  );
  const noArg = await cmd("PLAY");
  check(
    "PLAY with no path: clean bad-argument",
    !noArg.ok && noArg.code === "bad-argument",
  );
  const relative = await cmd("PLAY relative/path.wav");
  check(
    "PLAY with relative path: clean bad-argument",
    !relative.ok && relative.code === "bad-argument",
  );
  const missing = await cmd("PLAY /data/does-not-exist.wav");
  check(
    "PLAY missing file: clean not-found",
    !missing.ok && missing.code === "not-found",
  );
  const notAudio = await cmd(`PLAY ${path.join(FIXTURES, "not-audio.wav")}`);
  check(
    "PLAY non-audio file: clean error, daemon alive",
    !notAudio.ok && typeof notAudio.code === "string",
  );
  s = await cmd("STATUS");
  check("daemon alive after bad PLAYs", s.ok && !s.playing);

  // --- the 7 test WAVs -------------------------------------------------
  const mediaFiles = await fs.readdir(MEDIA).catch(() => []);
  const wavs = mediaFiles.filter((f) => f.endsWith(".wav")).sort();
  if (wavs.length === 0) {
    console.log("NOTE: 7 test WAVs absent — checking fixtures only");
  }
  check("test media: 7 WAVs present", wavs.length === 7, `found ${wavs.length}`);
  for (const name of wavs) {
    const p = path.join(MEDIA, name);
    const r = await cmd(`PLAY ${p}`);
    check(
      `play ${name}: ok, format wav`,
      r.ok && r.track?.format === "wav",
      JSON.stringify(r).slice(0, 120),
    );
    if (r.ok) {
      approx(
        `play ${name}: real duration`,
        r.durationSec,
        trackDurations[name] ?? 0,
        0.15,
      );
      await sleep(1500);
      s = await cmd("STATUS");
      check(
        `play ${name}: position advances in real time`,
        s.positionSec > 0.5 && s.positionSec < 3,
        `pos ${s.positionSec}`,
      );
      check(`play ${name}: still playing`, s.playing && !s.paused);
      await cmd("STOP");
    }
  }

  // --- pause / resume / seek / volume on one track --------------------
  const track1 = path.join(MEDIA, "01-sunrise-acoustic.wav");
  const first = wavs.length > 0 ? track1 : path.join(FIXTURES, "clip.wav");
  let r = await cmd(`PLAY ${first}`);
  check("play track 1: ok", r.ok);
  await sleep(1200);
  const paused = await cmd("PAUSE");
  check("pause: reports paused", paused.ok && paused.paused);
  const posA = paused.positionSec;
  await sleep(700);
  s = await cmd("STATUS");
  check(
    "pause: position frozen",
    Math.abs(s.positionSec - posA) < 0.05,
    `was ${posA}, now ${s.positionSec}`,
  );
  const resumed = await cmd("RESUME");
  check("resume: reports playing", resumed.ok && resumed.playing && !resumed.paused);
  await sleep(900);
  s = await cmd("STATUS");
  check(
    "resume: position advances again",
    s.positionSec > posA + 0.4,
    `was ${posA}, now ${s.positionSec}`,
  );

  const seeked = await cmd("SEEK 10");
  check("seek 10s: ok", seeked.ok);
  approx("seek 10s: position moves to 10", seeked.positionSec, 10, 0.4);
  await sleep(700);
  s = await cmd("STATUS");
  check(
    "seek: playback continues from 10",
    s.positionSec > 10 && s.positionSec < 12,
    `pos ${s.positionSec}`,
  );

  const seekNeg = await cmd("SEEK -1");
  check("seek -1: clean out-of-range", !seekNeg.ok && seekNeg.code === "out-of-range");
  const seekFar = await cmd("SEEK 9999");
  check(
    "seek past end: clean out-of-range",
    !seekFar.ok && seekFar.code === "out-of-range",
  );
  const seekGarbage = await cmd("SEEK abc");
  check(
    "seek garbage: clean bad-argument",
    !seekGarbage.ok && seekGarbage.code === "bad-argument",
  );
  const seekNaN = await cmd("SEEK NaN");
  check(
    "seek NaN: clean bad-argument (never UB)",
    !seekNaN.ok && seekNaN.code === "bad-argument",
  );
  s = await cmd("STATUS");
  check("daemon alive after bad seeks, still playing", s.ok && s.playing);

  const vol50 = await cmd("VOLUME 50");
  check("volume 50: applied", vol50.ok && vol50.volume === 50);
  const volHigh = await cmd("VOLUME 150");
  check("volume 150: clamped to 100, no crash", volHigh.ok && volHigh.volume === 100);
  const volLow = await cmd("VOLUME -5");
  check("volume -5: clamped to 0, no crash", volLow.ok && volLow.volume === 0);
  const volGarbage = await cmd("VOLUME loud");
  check(
    "volume garbage: clean bad-argument",
    !volGarbage.ok && volGarbage.code === "bad-argument",
  );
  const volNaN = await cmd("VOLUME NaN");
  check(
    "volume NaN: clean bad-argument (never UB)",
    !volNaN.ok && volNaN.code === "bad-argument",
  );
  await cmd("VOLUME 100");
  s = await cmd("STATUS");
  check("daemon alive after bad volumes, still playing", s.ok && s.playing);

  // Switching tracks mid-play replaces the old one.
  const second =
    wavs.length > 1
      ? path.join(MEDIA, "02-midnight-jazz.wav")
      : path.join(FIXTURES, "clip.flac");
  r = await cmd(`PLAY ${second}`);
  check("play while playing: switches track", r.ok && r.track?.path === second);
  await cmd("STOP");
  s = await cmd("STATUS");
  check("stop: back to idle", s.ok && !s.playing && s.track === null);

  // --- mp3 / flac / ogg / m4a / aac fixtures ---------------------------
  for (const [file, fmt] of [
    ["clip.mp3", "mp3"],
    ["clip.flac", "flac"],
    ["clip.ogg", "ogg"],
    ["clip.m4a", "m4a"],
    ["clip.aac", "aac"],
  ]) {
    r = await cmd(`PLAY ${path.join(FIXTURES, file)}`);
    check(
      `play ${file}: ok, format ${fmt}`,
      r.ok && r.track?.format === fmt,
      JSON.stringify(r).slice(0, 120),
    );
    if (r.ok) {
      approx(`play ${file}: real duration ~2s`, r.durationSec, 2, 0.35);
      // A 2s clip ends on its own: position must reach duration and
      // playing must go false — end-of-track, not a hang.
      await sleep(2600);
      s = await cmd("STATUS");
      check(
        `play ${file}: ends cleanly at duration`,
        !s.playing && Math.abs(s.positionSec - s.durationSec) < 0.15,
        `pos ${s.positionSec} dur ${s.durationSec}`,
      );
    }
  }

  // --- m4a seek: the AAC decoder must seek, not just play from 0 ------
  // (a seek that silently restarts at 0 would still "play", so check
  // the position lands at the seek target and advances from there).
  r = await cmd(`PLAY ${path.join(FIXTURES, "clip.m4a")}`);
  check("seek m4a: play ok before seek", r.ok && r.track?.format === "m4a");
  if (r.ok) {
    const seeked = await cmd("SEEK 1");
    check("seek m4a: SEEK 1 ok", seeked.ok);
    await sleep(500);
    s = await cmd("STATUS");
    check(
      "seek m4a: position lands at ~1s and advances",
      s.playing && s.positionSec >= 1.0 && s.positionSec < 1.9,
      `pos ${s.positionSec}`,
    );
    await cmd("STOP");
  }

  // --- SCAN -------------------------------------------------------------
  const scanDir = FIXTURES;
  const scan = await cmd(`SCAN ${scanDir}`);
  const names = (scan.tracks || []).map((t) => path.basename(t.path)).sort();
  check(
    "scan: finds the decodable fixtures",
    scan.ok &&
      names.includes("clip.mp3") &&
      names.includes("clip.flac") &&
      names.includes("clip.ogg") &&
      names.includes("clip.wav") &&
      names.includes("clip.m4a") &&
      names.includes("clip.aac"),
    names.join(","),
  );
  check(
    "scan: recurses into subdirectories (whole drive)",
    scan.ok &&
      names.includes("nested.wav") &&
      (scan.tracks || []).some((t) => t.path.includes("/sub/nested.wav")),
    names.join(","),
  );
  check(
    "scan: skips undecodable files, never fails",
    scan.ok && !names.includes("not-audio.wav") && !names.includes("truncated.wav"),
    names.join(","),
  );
  const clipTrack = (scan.tracks || []).find((t) => t.path.endsWith("clip.wav"));
  check(
    "scan: real probed duration (not hardcoded)",
    clipTrack && Math.abs(clipTrack.durationSec - 2) < 0.15,
    `dur ${clipTrack?.durationSec}`,
  );
  const m4aTrack = (scan.tracks || []).find((t) => t.path.endsWith("clip.m4a"));
  check(
    "scan: m4a probed duration is real (~2s)",
    m4aTrack && Math.abs(m4aTrack.durationSec - 2) < 0.15,
    `dur ${m4aTrack?.durationSec}`,
  );
  // --- embedded album art (Kevon, 2026-12-16) -------------------------
  // Synthesize covered copies of the fixtures (ID3 APIC, FLAC
  // PICTURE, MP4 covr) with a known 1x1 PNG and prove SCAN extracts
  // it to the cache byte-for-byte; the bare fixture reports "".
  {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
      "base64",
    );
    const be32 = (n) => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(n);
      return b;
    };
    const synchsafe = (n) =>
      Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
    const artDir = await fs.mkdtemp(path.join(path.dirname(SOCK), "sevyn-art-"));
    // MP3: ID3v2.4 APIC (front cover, PNG) + the fixture's audio.
    const mp3 = await fs.readFile(path.join(FIXTURES, "clip.mp3"));
    const mp3Audio =
      mp3.subarray(0, 3).toString() === "ID3"
        ? mp3.subarray(
            10 +
              (((mp3[6] & 0x7f) << 21) |
                ((mp3[7] & 0x7f) << 14) |
                ((mp3[8] & 0x7f) << 7) |
                (mp3[9] & 0x7f)),
          )
        : mp3;
    const apicBody = Buffer.concat([
      Buffer.from([0]),
      Buffer.from("image/png\0"),
      Buffer.from([3]),
      Buffer.from("\0"),
      png,
    ]);
    const apicFrame = Buffer.concat([
      Buffer.from("APIC"),
      synchsafe(apicBody.length),
      Buffer.from([0, 0]),
      apicBody,
    ]);
    const id3 = Buffer.concat([
      Buffer.from("ID3"),
      Buffer.from([4, 0, 0]),
      synchsafe(apicFrame.length),
      apicFrame,
    ]);
    await fs.writeFile(path.join(artDir, "covered.mp3"), Buffer.concat([id3, mp3Audio]));
    // FLAC: PICTURE block after STREAMINFO.
    const flac = await fs.readFile(path.join(FIXTURES, "clip.flac"));
    const mime = Buffer.from("image/png");
    const picture = Buffer.concat([
      be32(3),
      be32(mime.length),
      mime,
      be32(0),
      be32(1),
      be32(1),
      be32(24),
      be32(0),
      be32(png.length),
      png,
    ]);
    const picHead = Buffer.from([
      6,
      (picture.length >> 16) & 0xff,
      (picture.length >> 8) & 0xff,
      picture.length & 0xff,
    ]);
    const streamInfoLen = (flac[5] << 16) | (flac[6] << 8) | flac[7];
    const flacCovered = Buffer.concat([
      flac.subarray(0, 4 + 4 + streamInfoLen),
      picHead,
      picture,
      flac.subarray(4 + 4 + streamInfoLen),
    ]);
    await fs.writeFile(path.join(artDir, "covered.flac"), flacCovered);
    // M4A: covr/data appended inside moov (moov is the last atom).
    const m4a = await fs.readFile(path.join(FIXTURES, "clip.m4a"));
    const atom = (type, body) =>
      Buffer.concat([be32(body.length + 8), Buffer.from(type), body]);
    const covr = atom(
      "udta",
      atom(
        "meta",
        Buffer.concat([
          Buffer.alloc(4),
          atom(
            "ilst",
            atom("covr", atom("data", Buffer.concat([be32(14), be32(0), png]))),
          ),
        ]),
      ),
    );
    let moovAt = -1;
    for (let o = 0; o + 8 <= m4a.length;) {
      const size = m4a.readUInt32BE(o);
      if (m4a.subarray(o + 4, o + 8).toString() === "moov") moovAt = o;
      if (size <= 0) break;
      o += size;
    }
    const m4aCovered = Buffer.concat([m4a, covr]);
    m4aCovered.writeUInt32BE(m4a.readUInt32BE(moovAt) + covr.length, moovAt);
    await fs.writeFile(path.join(artDir, "covered.m4a"), m4aCovered);
    await fs.copyFile(path.join(FIXTURES, "clip.mp3"), path.join(artDir, "bare.mp3"));

    const artScan = await cmd(`SCAN ${artDir}`);
    const byName = Object.fromEntries(
      (artScan.tracks || []).map((t) => [path.basename(t.path), t]),
    );
    for (const name of ["covered.mp3", "covered.flac", "covered.m4a"]) {
      const t = byName[name];
      const cached =
        t && t.artworkPath ? await fs.readFile(t.artworkPath).catch(() => null) : null;
      check(
        `scan art: ${name} embedded cover extracted byte-for-byte`,
        cached !== null && cached.equals(png),
        t ? t.artworkPath : "track missing",
      );
    }
    check(
      "scan art: bare file reports no artwork",
      byName["bare.mp3"] !== undefined && byName["bare.mp3"].artworkPath === "",
      JSON.stringify(byName["bare.mp3"]?.artworkPath),
    );
    const played = await cmd(`PLAY ${path.join(artDir, "covered.mp3")}`);
    check(
      "play art: STATUS track carries the cover",
      played.ok &&
        played.track &&
        typeof played.track.artworkPath === "string" &&
        played.track.artworkPath.endsWith(".png"),
      JSON.stringify(played.track?.artworkPath),
    );
    await cmd("STOP");
    await fs.rm(artDir, { recursive: true, force: true });
  }

  const scanMissing = await cmd("SCAN /data/does-not-exist-dir");
  check(
    "scan missing dir: clean not-found",
    !scanMissing.ok && scanMissing.code === "not-found",
  );
  if (wavs.length === 7) {
    const full = await cmd(`SCAN ${MEDIA}`);
    check(
      "scan test media: all 7 WAVs, real durations",
      full.ok && full.tracks.length === 7 && full.tracks.every((t) => t.durationSec > 20),
      `found ${full.tracks?.length}`,
    );
  }

  // --- MP3 stream playback (internet radio) ---------------------------
  // A local HTTP server stands in for music.sevynos.org: chunked,
  // paced ~16 KB/s (128 kbps) looping the clip.mp3 fixture, exactly
  // the shape Caddy serves. Proves PLAY <url> connects, decodes,
  // advances position at 1x on the null device, pause freezes (the
  // daemon drains-and-discards), seek is refused, a 404 is a clean
  // stream-error, a finite Content-Length body ends cleanly, and a
  // dropped live connection reconnects instead of ending playback.
  {
    const http = await import("node:http");
    const clip = await fs.readFile(path.join(FIXTURES, "clip.mp3"));
    const clipWav = await fs.readFile(path.join(FIXTURES, "clip.wav"));
    const clipM4a = await fs.readFile(path.join(FIXTURES, "clip.m4a"));
    let dropConnections = 0;
    const streamServer = http.createServer((req, res) => {
      if (req.url === "/redir") {
        res.writeHead(302, { Location: "/stream" });
        res.end();
        return;
      }
      if (req.url === "/notfound") {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("no such station");
        return;
      }
      if (req.url === "/finite-wav" || req.url === "/finite-m4a") {
        const body = req.url === "/finite-wav" ? clipWav : clipM4a;
        res.writeHead(200, {
          "Content-Type": req.url === "/finite-wav" ? "audio/wav" : "audio/mp4",
          "Content-Length": body.length,
        });
        res.end(body);
        return;
      }
      if (req.url === "/finite") {
        res.writeHead(200, {
          "Content-Type": "audio/mpeg",
          "Content-Length": clip.length,
        });
        res.end(clip);
        return;
      }
      if (req.url === "/stream" || req.url === "/drop") {
        if (req.url === "/drop") dropConnections++;
        res.writeHead(200, {
          "Content-Type": "audio/mpeg",
          "Icy-Name": "Harness Radio",
        });
        // Chunked (no Content-Length), paced: 2 KB every 125 ms.
        const loop = Buffer.concat(Array(30).fill(clip));
        let off = 0;
        const timer = setInterval(() => {
          if (off >= loop.length) {
            clearInterval(timer);
            res.end();
            return;
          }
          res.write(loop.subarray(off, off + 2048));
          off += 2048;
        }, 125);
        if (req.url === "/drop" && dropConnections === 1) {
          // Kill the first connection mid-stream; audiod must
          // reconnect (second connection) and keep playing.
          setTimeout(() => {
            clearInterval(timer);
            req.socket.destroy();
          }, 2500);
        }
        req.on("close", () => clearInterval(timer));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => streamServer.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${streamServer.address().port}`;

    r = await cmd(`PLAY ${base}/redir`);
    check(
      "stream: PLAY redirect URL ok, format mp3, live duration 0",
      r.ok && r.playing && r.track?.format === "mp3" && r.durationSec === 0,
      JSON.stringify(r).slice(0, 160),
    );
    await sleep(2000);
    s = await cmd("STATUS");
    check(
      "stream: position advances in real time",
      s.playing && s.positionSec > 0.8 && s.positionSec < 3.5,
      `pos ${s.positionSec}`,
    );
    const streamPaused = await cmd("PAUSE");
    check("stream: pause reports paused", streamPaused.ok && streamPaused.paused);
    await sleep(1000);
    s = await cmd("STATUS");
    check(
      "stream: pause freezes position",
      Math.abs(s.positionSec - streamPaused.positionSec) < 0.05,
      `was ${streamPaused.positionSec}, now ${s.positionSec}`,
    );
    const streamResumed = await cmd("RESUME");
    check(
      "stream: resume reports playing",
      streamResumed.ok && streamResumed.playing && !streamResumed.paused,
    );
    await sleep(1200);
    s = await cmd("STATUS");
    check(
      "stream: resume advances again (live edge)",
      s.playing && s.positionSec > streamPaused.positionSec + 0.4,
      `was ${streamPaused.positionSec}, now ${s.positionSec}`,
    );
    const streamSeek = await cmd("SEEK 5");
    check(
      "stream: seek refused out-of-range",
      !streamSeek.ok && streamSeek.code === "out-of-range",
    );
    const stopStart = Date.now();
    const streamStop = await cmd("STOP");
    check(
      "stream: stop ok and prompt",
      streamStop.ok && !streamStop.playing && Date.now() - stopStart < 4000,
      `took ${Date.now() - stopStart}ms`,
    );

    const notFound = await cmd(`PLAY ${base}/notfound`);
    check(
      "stream: HTTP 404 is a clean stream-error",
      !notFound.ok && notFound.code === "stream-error",
      JSON.stringify(notFound).slice(0, 160),
    );
    s = await cmd("STATUS");
    check("stream: daemon alive after 404", s.ok && !s.playing);

    // Finite remote files (Tokrah music/voice): download + file
    // decoders — real duration, seek works, pause freezes instead
    // of draining the body to EOF.
    r = await cmd(`PLAY ${base}/finite-wav`);
    check(
      "finite wav: plays with real duration",
      r.ok && r.playing && r.track?.format === "wav" && r.durationSec > 1,
      JSON.stringify(r).slice(0, 160),
    );
    const finiteSeek = await cmd("SEEK 0.5");
    check(
      "finite wav: seek ok (not live-stream refusal)",
      finiteSeek.ok && Math.abs(finiteSeek.positionSec - 0.5) < 0.4,
      JSON.stringify(finiteSeek).slice(0, 160),
    );
    const finitePaused = await cmd("PAUSE");
    check("finite wav: pause reports paused", finitePaused.ok && finitePaused.paused);
    await sleep(1000);
    s = await cmd("STATUS");
    check(
      "finite wav: pause freezes (body not drained)",
      s.playing && s.paused && Math.abs(s.positionSec - finitePaused.positionSec) < 0.05,
      `was ${finitePaused.positionSec}, now ${s.positionSec}`,
    );
    const finiteResumed = await cmd("RESUME");
    check(
      "finite wav: resume continues",
      finiteResumed.ok && finiteResumed.playing && !finiteResumed.paused,
    );
    await cmd("STOP");

    r = await cmd(`PLAY ${base}/finite-m4a`);
    // m4a needs the ffmpeg build (CI + image); without it the clean
    // unsupported-format error is the correct answer.
    check(
      "finite m4a: plays (ffmpeg build) or clean unsupported-format",
      (r.ok && r.playing && r.track?.format === "m4a" && r.durationSec > 0) ||
        (!r.ok && r.code === "unsupported-format"),
      JSON.stringify(r).slice(0, 160),
    );
    await cmd("STOP");

    r = await cmd(`PLAY ${base}/finite`);
    check(
      "stream: finite mp3 body plays with real duration",
      r.ok && r.playing && r.durationSec > 1,
      JSON.stringify(r).slice(0, 160),
    );
    await sleep(3500);
    s = await cmd("STATUS");
    check(
      "stream: finite body ends cleanly, no reconnect loop",
      !s.playing && s.positionSec > 1.4,
      `pos ${s.positionSec}`,
    );
    await cmd("STOP");

    r = await cmd(`PLAY ${base}/drop`);
    check("stream: drop-test plays", r.ok && r.playing);
    // First connection dies at ~2.5s; backoff 1s; second connection
    // must be serving and position must keep advancing past it.
    await sleep(6000);
    s = await cmd("STATUS");
    const dropPos = s.positionSec;
    await sleep(1500);
    const sDrop2 = await cmd("STATUS");
    check(
      "stream: dropped connection reconnects and keeps playing",
      dropConnections >= 2 && sDrop2.playing && sDrop2.positionSec > dropPos + 0.4,
      `connections ${dropConnections}, pos ${dropPos} -> ${sDrop2.positionSec}`,
    );
    await cmd("STOP");
    streamServer.close();
  }

  // --- live audio (calls): mic capture + remote playout --------------
  // SHM ring layout, mirrored from v2/audio/audio-shm.h — keep in step.
  const SHM = {
    header: 64,
    chunk: 964, // 4-byte seq + 960 bytes (480 s16 mono samples)
    chunkCount: 128,
    frameSamples: 480,
    micMagic: 0x534556594e4d4943n, // "SEVYNMIC"
    remoteMagic: 0x534556594e524155n, // "SEVYNRAU"
    videoMagic: 0x534556594e564155n, // "SEVYNVAU"
    videoName: "/sevyn-video-audio",
    shmSize: 64 + 128 * 964,
  };
  const micStart = await cmd("MICSTART");
  check(
    "micstart: ok, 48 kHz, mic ring",
    micStart.ok &&
      micStart.streaming &&
      micStart.sampleRate === 48000 &&
      micStart.shm === "/sevyn-mic-audio",
    JSON.stringify(micStart).slice(0, 160),
  );
  const micStartAgain = await cmd("MICSTART");
  check(
    "micstart twice: idempotent, still streaming",
    micStartAgain.ok && micStartAgain.streaming,
  );
  await sleep(1200);
  const sMic1 = await cmd("STATUS");
  await sleep(1000);
  const sMic2 = await cmd("STATUS");
  const micDelta = sMic2.micFrames - sMic1.micFrames;
  check(
    "mic: frames advance at ~real time",
    sMic1.ok &&
      sMic1.micStreaming &&
      sMic2.micStreaming &&
      micDelta >= 40 &&
      micDelta <= 160,
    `delta ${micDelta} in ~1s`,
  );
  // Read the mic ring directly: header magic + rate, and the newest
  // chunk's seqlock discipline. (The null PCM returns silence, so
  // samples are zeros here — seq + write_pos are the proof, not
  // amplitude; a real mic proves non-zero samples on-device.)
  let micRingOk = false;
  let micRingDetail = "";
  try {
    const fd = await fs.open("/dev/shm/sevyn-mic-audio", "r");
    const head = Buffer.alloc(SHM.header);
    await fd.read(head, 0, SHM.header, 0);
    const magic = head.readBigUInt64LE(0);
    const rate = head.readUInt32LE(8);
    const wpos = head.readBigUInt64LE(32);
    const latest = Number(wpos - 1n);
    const chunk = Buffer.alloc(SHM.chunk);
    await fd.read(
      chunk,
      0,
      SHM.chunk,
      SHM.header + (latest % SHM.chunkCount) * SHM.chunk,
    );
    const seq = chunk.readUInt32LE(0);
    micRingOk =
      magic === SHM.micMagic && rate === 48000 && wpos > 100n && seq === (latest + 1) * 2;
    micRingDetail = `magic ${magic === SHM.micMagic}, rate ${rate}, wpos ${wpos}, seq ${seq} want ${(latest + 1) * 2}`;
    await fd.close();
  } catch (e) {
    micRingDetail = `read failed: ${e.message}`;
  }
  check("mic ring: header + newest chunk seq complete", micRingOk, micRingDetail);

  const liveStart = await cmd("LIVESTART");
  check(
    "livestart: ok, remote ring",
    liveStart.ok && liveStart.streaming && liveStart.shm === "/sevyn-remote-audio",
    JSON.stringify(liveStart).slice(0, 160),
  );
  const liveStartAgain = await cmd("LIVESTART");
  check(
    "livestart twice: idempotent, still streaming",
    liveStartAgain.ok && liveStartAgain.streaming,
  );
  // Feed the remote ring the way commsd will: a 440 Hz sine, one
  // 10 ms chunk per tick, written at the header's write_pos with
  // the seqlock discipline (odd while filling, even when complete).
  // While the writer feeds, liveFrames must advance and underruns
  // must (nearly) stop; when it stops, underruns resume (silence).
  const remoteFd = await fs.open("/dev/shm/sevyn-remote-audio", "r+");
  const remoteHead = Buffer.alloc(SHM.header);
  await remoteFd.read(remoteHead, 0, SHM.header, 0);
  check(
    "remote ring: header magic from audiod",
    remoteHead.readBigUInt64LE(0) === SHM.remoteMagic,
  );
  let phase = 0;
  const sineChunk = () => {
    const b = Buffer.alloc(SHM.chunk);
    for (let i = 0; i < SHM.frameSamples; i++) {
      b.writeInt16LE(
        Math.round(12000 * Math.sin((2 * Math.PI * 440 * phase) / 48000)),
        4 + i * 2,
      );
      phase++;
    }
    return b;
  };
  const writeRemoteChunk = async () => {
    const h = Buffer.alloc(8);
    await remoteFd.read(h, 0, 8, 32);
    const n = Number(h.readBigUInt64LE(0));
    const seq = (n + 1) * 2;
    const b = sineChunk();
    const off = SHM.header + (n % SHM.chunkCount) * SHM.chunk;
    b.writeUInt32LE(seq | 1, 0);
    await remoteFd.write(b, 0, SHM.chunk, off);
    b.writeUInt32LE(seq, 0);
    await remoteFd.write(b, 0, 4, off);
    const wp = Buffer.alloc(8);
    wp.writeBigUInt64LE(BigInt(n + 1), 0);
    await remoteFd.write(wp, 0, 8, 32);
  };
  const sLive0 = await cmd("STATUS");
  const writer = setInterval(() => void writeRemoteChunk(), 10);
  await sleep(1200);
  clearInterval(writer);
  const sLive1 = await cmd("STATUS");
  const liveDelta = sLive1.liveFrames - sLive0.liveFrames;
  const underrunDelta = sLive1.liveUnderruns - sLive0.liveUnderruns;
  check(
    "live: consumes real ring chunks while fed",
    sLive1.ok && sLive1.liveStreaming && liveDelta >= 30,
    `liveFrames +${liveDelta} in ~1.2s`,
  );
  check(
    "live: underruns stay low while fed",
    underrunDelta <= 25,
    `underruns +${underrunDelta} in ~1.2s`,
  );
  await sleep(600);
  const sLive2 = await cmd("STATUS");
  check(
    "live: silence fallback resumes underruns when unfed",
    sLive2.liveUnderruns > sLive1.liveUnderruns,
    `underruns ${sLive1.liveUnderruns} -> ${sLive2.liveUnderruns}`,
  );
  await remoteFd.close();
  const liveStop = await cmd("LIVESTOP");
  check("livestop: ok", liveStop.ok && !liveStop.streaming);
  const micStop = await cmd("MICSTOP");
  check("micstop: ok", micStop.ok && !micStop.streaming);
  const sAfter = await cmd("STATUS");
  await sleep(300);
  const sAfter2 = await cmd("STATUS");
  check(
    "live stop: counters frozen, daemon alive",
    sAfter.ok &&
      !sAfter.micStreaming &&
      !sAfter.liveStreaming &&
      sAfter2.micFrames === sAfter.micFrames &&
      sAfter2.liveFrames === sAfter.liveFrames,
    `micFrames ${sAfter.micFrames}, liveFrames ${sAfter.liveFrames}`,
  );

  // --- restart: a second run must flow immediately ----------------------
  // The rings are reused across stop/start (camd's lifetime rule),
  // so a restart must reset the positions: without the reset the
  // writer starts at chunk 0 while the header still says write_pos
  // N, and a reader opening at N waits until the writer laps N —
  // the mic would stay dead for ~the first run's length on the
  // second call. The proof call requires a second call to work
  // without a daemon restart, so this is asserted, not assumed.
  const micRestart = await cmd("MICSTART");
  check(
    "mic restart: ok after stop",
    micRestart.ok && micRestart.streaming && micRestart.sampleRate === 48000,
    JSON.stringify(micRestart).slice(0, 160),
  );
  await sleep(1200);
  const sRe1 = await cmd("STATUS");
  await sleep(1000);
  const sRe2 = await cmd("STATUS");
  const micReDelta = sRe2.micFrames - sRe1.micFrames;
  check(
    "mic restart: frames advance at ~real time",
    sRe1.ok && sRe1.micStreaming && micReDelta >= 40 && micReDelta <= 160,
    `delta ${micReDelta} in ~1s`,
  );
  let micReOk = false;
  let micReDetail = "";
  try {
    const fd = await fs.open("/dev/shm/sevyn-mic-audio", "r");
    const head = Buffer.alloc(SHM.header);
    await fd.read(head, 0, SHM.header, 0);
    const wpos = head.readBigUInt64LE(32);
    const latest = Number(wpos - 1n);
    const chunk = Buffer.alloc(SHM.chunk);
    await fd.read(
      chunk,
      0,
      SHM.chunk,
      SHM.header + (latest % SHM.chunkCount) * SHM.chunk,
    );
    const seq = chunk.readUInt32LE(0);
    // With the reset, wpos restarts near 0 (~120 after 1.2 s);
    // without it, wpos would still carry the first run's ~400+.
    micReOk = wpos < 300n && seq === (latest + 1) * 2;
    micReDetail = `wpos ${wpos}, seq ${seq} want ${(latest + 1) * 2}`;
    await fd.close();
  } catch (e) {
    micReDetail = `read failed: ${e.message}`;
  }
  check("mic restart: ring reset, newest chunk seq complete", micReOk, micReDetail);
  const micStop2 = await cmd("MICSTOP");
  check("micstop (restart): ok", micStop2.ok && !micStop2.streaming);

  // --- RECORD / RECORDSTOP: mic capture to a WAV file -------------------
  // The null PCM captures silence at real time, so this proves the
  // whole path except non-zero samples: frame flow, STATUS fields,
  // busy/already-exists/bad-path guards, and a finalized header that
  // matches the reported frame count byte-for-byte. A real mic on
  // the GF65 proves the samples themselves.
  const recDir = path.dirname(SOCK);
  const recPath = path.join(recDir, `sevyn-record-test-${process.pid}.wav`);
  const recExisting = path.join(recDir, `sevyn-record-existing-${process.pid}.wav`);
  await fs.rm(recPath, { force: true });
  await fs.writeFile(recExisting, "sentinel-do-not-overwrite");
  const sRec0 = await cmd("STATUS");
  check(
    "status: record fields present, not recording",
    sRec0.ok &&
      sRec0.recording === false &&
      typeof sRec0.recordPath === "string" &&
      typeof sRec0.recordFrames === "number" &&
      typeof sRec0.recordSampleRate === "number" &&
      sRec0.recordError === "",
    JSON.stringify(sRec0).slice(0, 200),
  );
  const recStopIdle = await cmd("RECORDSTOP");
  check(
    "recordstop while idle: clean idle error",
    !recStopIdle.ok && recStopIdle.code === "idle",
    JSON.stringify(recStopIdle),
  );
  const recRelative = await cmd("RECORD relative/take.wav");
  check(
    "record relative path: clean bad-argument",
    !recRelative.ok && recRelative.code === "bad-argument",
  );
  const recBadExt = await cmd(`RECORD ${path.join(recDir, `take-${process.pid}.mp3`)}`);
  check(
    "record non-.wav path: clean bad-argument",
    !recBadExt.ok && recBadExt.code === "bad-argument",
  );
  const recNoDir = await cmd(
    `RECORD ${path.join(recDir, "no-such-dir-xyz", "take.wav")}`,
  );
  check(
    "record into missing directory: clean not-found",
    !recNoDir.ok && recNoDir.code === "not-found",
    JSON.stringify(recNoDir),
  );
  const recOverwrite = await cmd(`RECORD ${recExisting}`);
  check(
    "record over existing file: clean already-exists",
    !recOverwrite.ok && recOverwrite.code === "already-exists",
    JSON.stringify(recOverwrite),
  );
  check(
    "record refused overwrite: sentinel untouched",
    (await fs.readFile(recExisting, "utf8")) === "sentinel-do-not-overwrite",
  );
  const recStart = await cmd(`RECORD ${recPath}`);
  check(
    "record: ok, recording, 48 kHz mono",
    recStart.ok &&
      recStart.recording &&
      recStart.path === recPath &&
      recStart.sampleRate === 48000 &&
      recStart.channels === 1 &&
      recStart.frames === 0,
    JSON.stringify(recStart).slice(0, 200),
  );
  const recAgain = await cmd(`RECORD ${path.join(recDir, `other-${process.pid}.wav`)}`);
  check(
    "record while recording: clean busy",
    !recAgain.ok && recAgain.code === "busy",
    JSON.stringify(recAgain),
  );
  const micDuringRec = await cmd("MICSTART");
  check(
    "micstart while recording: clean busy (single consumer)",
    !micDuringRec.ok && micDuringRec.code === "busy",
    JSON.stringify(micDuringRec),
  );
  const micStopDuringRec = await cmd("MICSTOP");
  check(
    "micstop while recording: ok, does not stop the take",
    micStopDuringRec.ok &&
      !micStopDuringRec.streaming &&
      micStopDuringRec.recording === true,
    JSON.stringify(micStopDuringRec),
  );
  await sleep(1100);
  const sRec1 = await cmd("STATUS");
  check(
    "status: recording with frames advancing at ~real time",
    sRec1.ok &&
      sRec1.recording &&
      sRec1.recordPath === recPath &&
      sRec1.recordSampleRate === 48000 &&
      sRec1.recordFrames >= 20000 &&
      sRec1.recordFrames <= 90000 &&
      !sRec1.micStreaming,
    `recordFrames ${sRec1.recordFrames} after ~1.1s`,
  );
  const recStop = await cmd("RECORDSTOP");
  check(
    "recordstop: ok, frames + duration reported, no error",
    recStop.ok &&
      !recStop.recording &&
      recStop.path === recPath &&
      recStop.frames >= sRec1.recordFrames &&
      recStop.sampleRate === 48000 &&
      Math.abs(recStop.durationSec - recStop.frames / 48000) < 0.01 &&
      recStop.error === "",
    JSON.stringify(recStop).slice(0, 200),
  );
  const sRec2 = await cmd("STATUS");
  check(
    "status after recordstop: last take kept, frames frozen",
    sRec2.ok &&
      !sRec2.recording &&
      sRec2.recordPath === recPath &&
      sRec2.recordFrames === recStop.frames,
    `recordFrames ${sRec2.recordFrames}, stop frames ${recStop.frames}`,
  );
  // The finalized WAV: canonical 44-byte PCM header whose sizes
  // match the reported frame count and the bytes on disk.
  const wav = await fs.readFile(recPath);
  const wavOk =
    wav.length === 44 + recStop.frames * 2 &&
    wav.toString("ascii", 0, 4) === "RIFF" &&
    wav.readUInt32LE(4) === 36 + recStop.frames * 2 &&
    wav.toString("ascii", 8, 12) === "WAVE" &&
    wav.toString("ascii", 12, 16) === "fmt " &&
    wav.readUInt32LE(16) === 16 &&
    wav.readUInt16LE(20) === 1 && // PCM
    wav.readUInt16LE(22) === 1 && // mono
    wav.readUInt32LE(24) === 48000 &&
    wav.readUInt32LE(28) === 96000 && // byte rate
    wav.readUInt16LE(32) === 2 && // block align
    wav.readUInt16LE(34) === 16 && // bits
    wav.toString("ascii", 36, 40) === "data" &&
    wav.readUInt32LE(40) === recStop.frames * 2;
  check(
    "recorded WAV: finalized header matches frames + file size",
    wavOk,
    `file ${wav.length} bytes, frames ${recStop.frames}`,
  );
  const recStopAgain = await cmd("RECORDSTOP");
  check(
    "recordstop twice: clean idle error",
    !recStopAgain.ok && recStopAgain.code === "idle",
  );
  // The other direction of single-consumer: a call holding the mic
  // refuses RECORD, and the finished take still refuses overwrite.
  const micForBusy = await cmd("MICSTART");
  check("micstart for record-busy check: ok", micForBusy.ok);
  const recDuringCall = await cmd(
    `RECORD ${path.join(recDir, `during-call-${process.pid}.wav`)}`,
  );
  check(
    "record while call holds mic: clean busy",
    !recDuringCall.ok && recDuringCall.code === "busy",
    JSON.stringify(recDuringCall),
  );
  await cmd("MICSTOP");
  const recOverwriteTake = await cmd(`RECORD ${recPath}`);
  check(
    "record over finished take: clean already-exists",
    !recOverwriteTake.ok && recOverwriteTake.code === "already-exists",
  );
  await fs.rm(recPath, { force: true });
  await fs.rm(recExisting, { force: true });

  // --- video audio: VIDEOSTART / VIDEOSTOP ---------------------------
  // The video ring is videod-owned: audiod opens the existing
  // segment, never creates it. So this section plays videod's part
  // first (create the ring with the SEVYNVAU magic, the way videod
  // does on OPEN), then drives VIDEOSTART/STOP and feeds sine
  // chunks at the header's write_pos. The ring is test-owned here:
  // audiod must NOT unlink it on stop (videod owns that), so the
  // test removes it at the end.
  const sVid0 = await cmd("STATUS");
  check(
    "status: video fields present, not streaming",
    sVid0.ok &&
      sVid0.videoStreaming === false &&
      sVid0.videoFrames === 0 &&
      sVid0.videoUnderruns === 0,
    `videoStreaming ${sVid0.videoStreaming}, videoFrames ${sVid0.videoFrames}`,
  );
  const videoStopIdle = await cmd("VIDEOSTOP");
  check(
    "videostop while idle: ok, stays stopped",
    videoStopIdle.ok && !videoStopIdle.streaming,
  );
  await fs.rm("/dev/shm/sevyn-video-audio", { force: true });
  const videoStartNoRing = await cmd("VIDEOSTART");
  check(
    "videostart with no ring: clean failure, daemon alive",
    !videoStartNoRing.ok && typeof videoStartNoRing.code === "string",
    videoStartNoRing.code,
  );
  // Create the ring the way videod does.
  const createVideoRing = async (path) => {
    const fd = await fs.open(path, "w+");
    await fd.truncate(SHM.shmSize);
    const head = Buffer.alloc(SHM.header);
    head.writeBigUInt64LE(SHM.videoMagic, 0);
    head.writeUInt32LE(48000, 8);
    head.writeUInt32LE(1, 12);
    head.writeUInt32LE(480, 16);
    head.writeUInt32LE(960, 20);
    head.writeUInt32LE(128, 24);
    await fd.write(head, 0, SHM.header, 0);
    return fd;
  };
  const videoFd = await createVideoRing("/dev/shm/sevyn-video-audio");
  const videoStart = await cmd("VIDEOSTART");
  check(
    "videostart: ok, video ring",
    videoStart.ok && videoStart.streaming && videoStart.shm === SHM.videoName,
    JSON.stringify(videoStart).slice(0, 160),
  );
  const videoStartAgain = await cmd("VIDEOSTART");
  check(
    "videostart twice: idempotent, still streaming",
    videoStartAgain.ok && videoStartAgain.streaming,
  );
  // Feed the video ring the way videod will: a 440 Hz sine, one
  // 10 ms chunk per tick, at the header's write_pos with the
  // seqlock discipline. videoFrames must advance; underruns must
  // stay low while fed.
  const writeVideoChunk = async (fd = videoFd) => {
    const h = Buffer.alloc(8);
    await fd.read(h, 0, 8, 32);
    const n = Number(h.readBigUInt64LE(0));
    const seq = (n + 1) * 2;
    const b = sineChunk();
    const off = SHM.header + (n % SHM.chunkCount) * SHM.chunk;
    b.writeUInt32LE(seq | 1, 0);
    await fd.write(b, 0, SHM.chunk, off);
    b.writeUInt32LE(seq, 0);
    await fd.write(b, 0, 4, off);
    const wp = Buffer.alloc(8);
    wp.writeBigUInt64LE(BigInt(n + 1), 0);
    await fd.write(wp, 0, 8, 32);
  };
  const sVid1 = await cmd("STATUS");
  const videoWriter = setInterval(() => void writeVideoChunk(), 10);
  await sleep(1200);
  clearInterval(videoWriter);
  const sVid2 = await cmd("STATUS");
  const videoDelta = sVid2.videoFrames - sVid1.videoFrames;
  const videoUnderrunDelta = sVid2.videoUnderruns - sVid1.videoUnderruns;
  check(
    "video: consumes real ring chunks while fed",
    sVid2.ok && sVid2.videoStreaming && videoDelta >= 15,
    `videoFrames +${videoDelta} in ~1.2s`,
  );
  check(
    "video: underruns stay low while fed",
    videoUnderrunDelta <= 40,
    `underruns +${videoUnderrunDelta} in ~1.2s`,
  );
  const videoStop = await cmd("VIDEOSTOP");
  check("videostop: ok", videoStop.ok && !videoStop.streaming);
  const sVid3 = await cmd("STATUS");
  await sleep(300);
  const sVid4 = await cmd("STATUS");
  check(
    "video stop: counters frozen, daemon alive",
    sVid3.ok &&
      !sVid3.videoStreaming &&
      sVid4.videoFrames === sVid3.videoFrames &&
      sVid4.videoUnderruns === sVid3.videoUnderruns,
    `videoFrames ${sVid3.videoFrames}, videoUnderruns ${sVid3.videoUnderruns}`,
  );
  // Restart: the ring is still there (audiod never unlinks it),
  // so a second VIDEOSTART must flow again without a restart.
  const videoRestart = await cmd("VIDEOSTART");
  check(
    "video restart: ok after stop",
    videoRestart.ok && videoRestart.streaming,
    JSON.stringify(videoRestart).slice(0, 160),
  );
  const sVid5 = await cmd("STATUS");
  const videoWriter2 = setInterval(() => void writeVideoChunk(), 10);
  await sleep(800);
  clearInterval(videoWriter2);
  const sVid6 = await cmd("STATUS");
  check(
    "video restart: frames advance again",
    sVid6.videoFrames > sVid5.videoFrames,
    `videoFrames ${sVid5.videoFrames} -> ${sVid6.videoFrames}`,
  );
  // Videod crash+respawn (GF65 2027-01-01 audio stopped): the
  // segment under the name is REPLACED while audiod's pump is
  // running on the old one. Feeding only the new ring must starve
  // the old pump (frames frozen — the stale-ring silence), and a
  // fresh VIDEOSTART must remap onto the new segment so frames
  // advance again, with no VIDEOSTOP and no daemon restart. The
  // replacement is built beside the old ring and renamed over it,
  // so its inode provably differs (both existed at once), exactly
  // like videod's unlink+recreate while audiod holds the old fd.
  const videoFd2 = await createVideoRing("/dev/shm/sevyn-video-audio.new");
  await fs.rename("/dev/shm/sevyn-video-audio.new", "/dev/shm/sevyn-video-audio");
  const sVidR0 = await cmd("STATUS");
  const videoWriter3 = setInterval(() => void writeVideoChunk(videoFd2), 10);
  await sleep(600);
  const sVidR1 = await cmd("STATUS");
  check(
    "video segment replaced: old pump starves on stale ring",
    sVidR1.videoStreaming && sVidR1.videoFrames - sVidR0.videoFrames <= 2,
    `videoFrames ${sVidR0.videoFrames} -> ${sVidR1.videoFrames} while only the new ring is fed`,
  );
  const videoRebind = await cmd("VIDEOSTART");
  check(
    "videostart after segment replace: ok, still streaming",
    videoRebind.ok && videoRebind.streaming,
    JSON.stringify(videoRebind).slice(0, 160),
  );
  await sleep(900);
  clearInterval(videoWriter3);
  const sVidR2 = await cmd("STATUS");
  check(
    "video segment replaced: frames advance on the new ring after rebind",
    sVidR2.videoFrames - sVidR1.videoFrames >= 15,
    `videoFrames ${sVidR1.videoFrames} -> ${sVidR2.videoFrames}`,
  );
  const videoStop2 = await cmd("VIDEOSTOP");
  check("videostop (restart): ok", videoStop2.ok && !videoStop2.streaming);
  // VIDEOSTOP unmaps: with the ring gone, VIDEOSTART must fail
  // cleanly instead of pumping a kept stale mapping.
  await fs.rm("/dev/shm/sevyn-video-audio", { force: true });
  const videoStartAfterStopNoRing = await cmd("VIDEOSTART");
  check(
    "videostart after stop with no ring: clean failure (stop unmapped)",
    !videoStartAfterStopNoRing.ok &&
      typeof videoStartAfterStopNoRing.code === "string",
    videoStartAfterStopNoRing.code,
  );
  // Baseline the video counter AFTER the stop returns: VIDEOSTOP
  // joins the consumer thread, so the counter is frozen from here
  // on. The pre-stop sVid6 reading is not a valid baseline — the
  // consumer was still running and could consume one more queued
  // chunk before the stop took effect (CI lost that race:
  // videoFrames 192 -> 193; sandbox reproduces it ~2/12 runs).
  // Reading the baseline after the stop tests exactly the intent:
  // LIVESTART must not disturb the video counters.
  const sVidStop = await cmd("STATUS");
  // The two live consumers are independent: LIVE still starts
  // after video stops, and its counters are untouched by video.
  const liveAfterVideo = await cmd("LIVESTART");
  check(
    "live starts independently after video stop",
    liveAfterVideo.ok && liveAfterVideo.streaming,
  );
  const sBoth = await cmd("STATUS");
  check(
    "status: live + video counters independent",
    sBoth.ok &&
      sBoth.liveStreaming &&
      !sBoth.videoStreaming &&
      sBoth.videoFrames === sVidStop.videoFrames,
    `liveFrames ${sBoth.liveFrames}, videoFrames ${sBoth.videoFrames}`,
  );
  const liveAfterVideoStop = await cmd("LIVESTOP");
  check(
    "livestop (after video): ok",
    liveAfterVideoStop.ok && !liveAfterVideoStop.streaming,
  );
  await videoFd.close();
  await videoFd2.close();
  await fs.rm("/dev/shm/sevyn-video-audio", { force: true });

  // --- ROUTE (Bluetooth A2DP output routing) -----------------------------
  const routeBt = await cmd("ROUTE bluetooth AA:BB:CC:DD:EE:FF");
  check(
    "route bluetooth: ok + STATUS reports it",
    routeBt.ok &&
      routeBt.outputRoute === "bluetooth" &&
      routeBt.outputDevice === "AA:BB:CC:DD:EE:FF",
    JSON.stringify(routeBt),
  );
  const routeBad = await cmd("ROUTE bluetooth not-a-mac");
  check(
    "route bluetooth bad MAC: clean bad-argument",
    !routeBad.ok && routeBad.code === "bad-argument",
    JSON.stringify(routeBad),
  );
  const routeDef = await cmd("ROUTE default");
  check(
    "route default: back to built-in",
    routeDef.ok && routeDef.outputRoute === "default" && routeDef.outputDevice === "",
    JSON.stringify(routeDef),
  );

  // --- re-probe on PLAY (2026-12-12 no-audio fix) -----------------------
  // A daemon whose startup probe failed must not stay
  // available:false forever: PLAY re-probes. Here the device never
  // appears (hw:99), so PLAY must fail cleanly with no-audio-device
  // and the daemon must stay up answering STATUS available:false —
  // the success path needs hardware appearing mid-session (GF65).
  {
    const sock2 = SOCK + ".reprobe";
    await fs.rm(sock2, { force: true });
    const proc2 = spawn(BIN, ["--socket", sock2, "--device", "hw:99"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let connected2 = false;
    for (let i = 0; i < 50 && !connected2; i++) {
      await sleep(100);
      try {
        await fs.stat(sock2);
        connected2 = true;
      } catch {
        /* not yet */
      }
    }
    check("reprobe: second daemon socket appears", connected2);
    if (connected2) {
      const client2 = net.connect(sock2);
      let buf2 = "";
      const waiters2 = [];
      client2.on("data", (chunk) => {
        buf2 += chunk.toString("utf8");
        let idx;
        while ((idx = buf2.indexOf("\n")) >= 0) {
          const line = buf2.slice(0, idx);
          buf2 = buf2.slice(idx + 1);
          const w = waiters2.shift();
          if (w) w(JSON.parse(line));
        }
      });
      await new Promise((resolve) => client2.once("connect", resolve));
      const cmd2 = (line) =>
        new Promise((resolve) => {
          waiters2.push(resolve);
          client2.write(line + "\n");
        });
      const s2 = await cmd2("STATUS");
      check(
        "reprobe: startup probe failure reports available:false",
        s2.ok && s2.available === false,
        JSON.stringify(s2).slice(0, 160),
      );
      const play2 = await cmd2(`PLAY ${path.join(FIXTURES, "clip.wav")}`);
      check(
        "reprobe: PLAY re-probes and fails cleanly, no crash",
        !play2.ok && play2.code === "no-audio-device",
        JSON.stringify(play2).slice(0, 160),
      );
      const s3 = await cmd2("STATUS");
      check("reprobe: daemon alive after failed re-probe", s3.ok);
      const mixer2 = await cmd2("MIXERVOLUME 50");
      check(
        "reprobe: MIXERVOLUME clean no-audio-device while unavailable",
        !mixer2.ok && mixer2.code === "no-audio-device",
      );
      await cmd2("SHUTDOWN");
      client2.end();
    }
    await Promise.race([
      new Promise((resolve) => proc2.once("close", resolve)),
      sleep(5000),
    ]);
    proc2.kill("SIGKILL");
    await fs.rm(sock2, { force: true });
  }

  // --- DJ engine (Sevyn Radio) -------------------------------------
  {
    const http = await import("node:http");
    // 8 s stereo sine WAV at 48 kHz so decks have room to cue/pitch.
    const djWav = path.join(path.dirname(SOCK), "sevyn-dj-test.wav");
    {
      const rate = 48000;
      const frames = rate * 8;
      const data = Buffer.alloc(frames * 4);
      for (let i = 0; i < frames; i++) {
        const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12000);
        data.writeInt16LE(v, i * 4);
        data.writeInt16LE(v, i * 4 + 2);
      }
      const hdr = Buffer.alloc(44);
      hdr.write("RIFF", 0);
      hdr.writeUInt32LE(36 + data.length, 4);
      hdr.write("WAVEfmt ", 8);
      hdr.writeUInt32LE(16, 16);
      hdr.writeUInt16LE(1, 20);
      hdr.writeUInt16LE(2, 22);
      hdr.writeUInt32LE(rate, 24);
      hdr.writeUInt32LE(rate * 4, 28);
      hdr.writeUInt16LE(4, 32);
      hdr.writeUInt16LE(16, 34);
      hdr.write("data", 36);
      hdr.writeUInt32LE(data.length, 40);
      await fs.writeFile(djWav, Buffer.concat([hdr, data]));
    }

    let dj = await cmd("DJSTATUS");
    check(
      "dj: idle status, decks empty, broadcast off",
      dj.ok &&
        dj.dj.decks.length === 2 &&
        !dj.dj.decks[0].loaded &&
        !dj.dj.decks[1].loaded &&
        dj.dj.broadcast.state === "off",
      JSON.stringify(dj).slice(0, 160),
    );
    const djIdlePlay = await cmd("DJPLAY A");
    check(
      "dj: play empty deck is clean idle",
      !djIdlePlay.ok && djIdlePlay.code === "idle",
    );
    const djBadDeck = await cmd("DJPLAY C");
    check(
      "dj: bad deck is clean bad-argument",
      !djBadDeck.ok && djBadDeck.code === "bad-argument",
    );
    const djMissing = await cmd("DJLOAD A /data/does-not-exist.wav");
    check(
      "dj: load missing file is clean not-found",
      !djMissing.ok && djMissing.code === "not-found",
      JSON.stringify(djMissing),
    );
    const djRel = await cmd("DJLOAD A relative.wav");
    check(
      "dj: load relative path is clean bad-argument",
      !djRel.ok && djRel.code === "bad-argument",
    );

    dj = await cmd(`DJLOAD A ${djWav}`);
    check(
      "dj: deck A loads local file with real duration",
      dj.ok && dj.dj.decks[0].loaded && Math.abs(dj.dj.decks[0].durationSec - 8) < 0.1,
      JSON.stringify(dj.dj?.decks?.[0]),
    );

    // Finite file URL loads deck B — the station-track shape: the
    // endpoint requires the login token, which rides as the DJLOAD
    // trailing argument and must reach the server as an
    // Authorization: Bearer header without ever appearing in the
    // deck path / status reply.
    const seenAuth = [];
    const fileServer = http.createServer(async (req, res) => {
      seenAuth.push(req.headers.authorization || "");
      if (req.url === "/redir.wav") {
        res.writeHead(302, { Location: "/api/tracks/42/file" });
        return res.end();
      }
      if (req.headers.authorization !== "Bearer load-token-xyz") {
        res.writeHead(401, { "Content-Type": "application/json" });
        return res.end('{"error":"login required"}');
      }
      const body = await fs.readFile(djWav);
      res.writeHead(200, {
        "Content-Type": "audio/wav",
        "Content-Length": body.length,
      });
      res.end(body);
    });
    await new Promise((r) => fileServer.listen(0, "127.0.0.1", r));
    const trackUrl = `http://127.0.0.1:${fileServer.address().port}/api/tracks/42/file`;
    const djNoAuth = await cmd(`DJLOAD B ${trackUrl}`);
    check(
      "dj: station track without token is a clean stream-error",
      !djNoAuth.ok && djNoAuth.code === "stream-error" && /401/.test(djNoAuth.error),
      JSON.stringify(djNoAuth),
    );
    dj = await cmd(`DJLOAD B ${trackUrl} load-token-xyz`);
    check(
      "dj: deck B loads authenticated track-file URL, token not in status",
      dj.ok &&
        dj.dj.decks[1].loaded &&
        dj.dj.decks[1].durationSec > 7.9 &&
        dj.dj.decks[1].path === trackUrl &&
        !JSON.stringify(dj).includes("load-token-xyz") &&
        seenAuth.includes("Bearer load-token-xyz"),
      JSON.stringify(dj).slice(0, 200),
    );
    // Same-host redirect keeps the token (cross-host drops it).
    dj = await cmd(
      `DJLOAD B http://127.0.0.1:${fileServer.address().port}/redir.wav load-token-xyz`,
    );
    check(
      "dj: same-host redirect load keeps auth",
      dj.ok && dj.dj.decks[1].loaded && !JSON.stringify(dj).includes("load-token-xyz"),
      JSON.stringify(dj).slice(0, 160),
    );
    fileServer.close();

    dj = await cmd("DJPLAY A");
    check("dj: deck A plays", dj.ok && dj.dj.decks[0].playing);
    await sleep(1100);
    dj = await cmd("DJSTATUS");
    check(
      "dj: position advances in real time, master open on null device",
      dj.dj.decks[0].positionSec > 0.6 &&
        dj.dj.decks[0].positionSec < 2 &&
        dj.dj.masterAvailable &&
        dj.dj.peak > 0,
      `pos ${dj.dj.decks[0].positionSec} peak ${dj.dj.peak}`,
    );
    dj = await cmd("DJPAUSE A");
    const djPosA = dj.dj.decks[0].positionSec;
    await sleep(600);
    dj = await cmd("DJSTATUS");
    check(
      "dj: pause freezes position",
      !dj.dj.decks[0].playing && Math.abs(dj.dj.decks[0].positionSec - djPosA) < 0.05,
      `was ${djPosA}, now ${dj.dj.decks[0].positionSec}`,
    );
    dj = await cmd("DJCUE A 2.5");
    check("dj: cue set", dj.ok && Math.abs(dj.dj.decks[0].cueSec - 2.5) < 0.01);
    dj = await cmd("DJCUEPLAY A");
    check(
      "dj: cue-play jumps to cue and plays",
      dj.ok && dj.dj.decks[0].playing && Math.abs(dj.dj.decks[0].positionSec - 2.5) < 0.2,
      `pos ${dj.dj.decks[0].positionSec}`,
    );
    const djCueOor = await cmd("DJCUE A 99");
    check(
      "dj: cue out of range is clean out-of-range",
      !djCueOor.ok && djCueOor.code === "out-of-range",
    );
    dj = await cmd("DJSEEK A 1");
    check("dj: seek", dj.ok && Math.abs(dj.dj.decks[0].positionSec - 1) < 0.2);
    dj = await cmd("DJPITCH A 8");
    check("dj: pitch +8%", dj.ok && dj.dj.decks[0].pitchPct === 8);
    dj = await cmd("DJPITCH A 999");
    check("dj: pitch clamps to +50", dj.ok && dj.dj.decks[0].pitchPct === 50);
    await cmd("DJPITCH A 0");
    dj = await cmd("DJCHANNEL A 80");
    check("dj: channel volume", dj.ok && dj.dj.decks[0].channel === 80);
    dj = await cmd("DJEQ A -24 3 12");
    check(
      "dj: 3-band EQ",
      dj.ok && dj.dj.decks[0].eqDb[0] === -24 && dj.dj.decks[0].eqDb[2] === 12,
    );
    dj = await cmd("DJFILTER A -60");
    check("dj: filter lowpass side", dj.ok && dj.dj.decks[0].filter === -60);
    dj = await cmd("DJFILTER A 40");
    check("dj: filter highpass side", dj.ok && dj.dj.decks[0].filter === 40);
    await cmd("DJFILTER A 0");
    await cmd("DJEQ A 0 0 0");
    dj = await cmd("DJXFADER -100 smooth");
    check(
      "dj: crossfader full A, smooth curve",
      dj.ok && dj.dj.xfader === -100 && dj.dj.xfaderCurve === "smooth",
    );
    dj = await cmd("DJXFADER 100 sharp");
    check(
      "dj: crossfader full B, sharp curve",
      dj.ok && dj.dj.xfader === 100 && dj.dj.xfaderCurve === "sharp",
    );
    await cmd("DJXFADER 0 smooth");
    dj = await cmd("DJMASTER 90");
    check("dj: master volume", dj.ok && dj.dj.master === 90);
    await cmd("DJMASTER 100");

    for (const fx of ["echo A 60 375", "reverb BOTH 50 60", "flanger B 40 0.5"]) {
      dj = await cmd(`DJFX ${fx}`);
      const want = fx.split(" ")[0];
      check(
        `dj: FX ${want} assigned`,
        dj.ok && dj.dj.fx.type === want,
        JSON.stringify(dj.dj?.fx),
      );
      await sleep(300);
    }
    dj = await cmd("DJFX off");
    check("dj: FX off", dj.ok && dj.dj.fx.type === "off");
    const djBadFx = await cmd("DJFX chorus");
    check(
      "dj: bad FX is clean bad-argument",
      !djBadFx.ok && djBadFx.code === "bad-argument",
    );

    for (const pad of ["airhorn", "siren", "shot"]) {
      dj = await cmd(`DJPAD ${pad}`);
      check(`dj: pad ${pad} fires`, dj.ok && dj.dj.padsActive >= 1);
      await sleep(250);
    }
    dj = await cmd("DJPAD scratch A");
    check("dj: pad scratch on deck A", dj.ok);
    await sleep(1200);
    dj = await cmd("DJSTATUS");
    check(
      "dj: scratch ends, deck A still playing",
      dj.dj.decks[0].playing,
      `pos ${dj.dj.decks[0].positionSec}`,
    );
    dj = await cmd("DJPAD rewind A");
    check("dj: pad rewind on deck A", dj.ok);
    await sleep(900);
    dj = await cmd("DJSTATUS");
    check("dj: rewind ends, deck A playing again", dj.dj.decks[0].playing);
    const djBadPad = await cmd("DJPAD laser");
    check(
      "dj: bad pad is clean bad-argument",
      !djBadPad.ok && djBadPad.code === "bad-argument",
    );

    // Broadcast: local live-session endpoint captures PCM chunk POSTs.
    const chunks = [];
    const bcServer = http.createServer((req, res) => {
      const parts = [];
      req.on("data", (c) => parts.push(c));
      req.on("end", () => {
        chunks.push({ url: req.url, headers: req.headers, body: Buffer.concat(parts) });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      });
    });
    await new Promise((r) => bcServer.listen(0, "127.0.0.1", r));
    const bcUrl = `http://127.0.0.1:${bcServer.address().port}/api/live/chunk?session=sess-123`;
    const djBadBc = await cmd("DJBROADCAST ftp://example.com sess tok");
    check(
      "dj: broadcast bad URL is clean bad-argument",
      !djBadBc.ok && djBadBc.code === "bad-argument",
    );
    dj = await cmd(`DJBROADCAST ${bcUrl} sess-123 secret-token-xyz`);
    check(
      "dj: broadcast starts, token never in status",
      dj.ok && dj.dj.broadcast.active && !JSON.stringify(dj).includes("secret-token-xyz"),
      JSON.stringify(dj.dj?.broadcast),
    );
    await sleep(1600);
    dj = await cmd("DJSTATUS");
    check(
      "dj: broadcast chunks POSTed, state live",
      chunks.length >= 3 &&
        dj.dj.broadcast.state === "live" &&
        dj.dj.broadcast.chunksSent >= 3,
      `server ${chunks.length}, sent ${dj.dj.broadcast.chunksSent}, ` +
        `state ${dj.dj.broadcast.state}, err ${dj.dj.broadcast.error}`,
    );
    if (chunks.length > 0) {
      const c0 = chunks[0];
      let energy = 0;
      for (let i = 0; i + 1 < c0.body.length; i += 2)
        energy += Math.abs(c0.body.readInt16LE(i));
      check(
        "dj: chunk headers carry session/token/seq/format",
        c0.url === "/api/live/chunk?session=sess-123" &&
          c0.headers.authorization === "Bearer secret-token-xyz" &&
          c0.headers["x-sevyn-session"] === "sess-123" &&
          Number(c0.headers["x-sevyn-seq"]) >= 1 &&
          /audio\/L16/.test(c0.headers["content-type"] || ""),
        JSON.stringify(c0.headers),
      );
      check(
        "dj: chunk body is 250ms stereo s16 PCM with real signal",
        c0.body.length === 48000 && energy > 0,
        `bytes ${c0.body.length}, energy ${energy}`,
      );
      const seqs = chunks.map((c) => Number(c.headers["x-sevyn-seq"]));
      check(
        "dj: chunk seq increases",
        seqs.every((v, i) => i === 0 || v > seqs[i - 1]),
        seqs.join(","),
      );
    }
    dj = await cmd("DJBROADCAST OFF");
    check(
      "dj: broadcast off",
      dj.ok && !dj.dj.broadcast.active && dj.dj.broadcast.state === "off",
    );
    bcServer.close();

    // 401 from the endpoint stops broadcast with an honest error.
    const authServer = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(401);
        res.end("no");
      });
    });
    await new Promise((r) => authServer.listen(0, "127.0.0.1", r));
    await cmd(
      `DJBROADCAST http://127.0.0.1:${authServer.address().port}/chunks sess bad-token`,
    );
    await sleep(900);
    dj = await cmd("DJSTATUS");
    check(
      "dj: 401 stops broadcast with honest error",
      !dj.dj.broadcast.active &&
        dj.dj.broadcast.state === "error" &&
        /401/.test(dj.dj.broadcast.error),
      JSON.stringify(dj.dj.broadcast),
    );
    authServer.close();

    // --- BPM / waveform / hot cues / loops / sync -------------------
    {
      const wave = await cmd("DJWAVE A");
      check(
        "dj: DJWAVE returns 240 real peaks for the sine deck",
        wave.ok &&
          wave.wave &&
          wave.wave.peaks.length === 240 &&
          Math.max(...wave.wave.peaks) >= 30,
        JSON.stringify(wave).slice(0, 160),
      );
      const waveBad = await cmd("DJWAVE C");
      check(
        "dj: DJWAVE bad deck is clean bad-argument",
        !waveBad.ok && waveBad.code === "bad-argument",
      );

      const writeWav = async (file, seconds, gen) => {
        const rate = 48000;
        const frames = rate * seconds;
        const data = Buffer.alloc(frames * 4);
        for (let i = 0; i < frames; i++) {
          const v = Math.max(-32767, Math.min(32767, Math.round(gen(i / rate))));
          data.writeInt16LE(v, i * 4);
          data.writeInt16LE(v, i * 4 + 2);
        }
        const hdr = Buffer.alloc(44);
        hdr.write("RIFF", 0);
        hdr.writeUInt32LE(36 + data.length, 4);
        hdr.write("WAVEfmt ", 8);
        hdr.writeUInt32LE(16, 16);
        hdr.writeUInt16LE(1, 20);
        hdr.writeUInt16LE(2, 22);
        hdr.writeUInt32LE(rate, 24);
        hdr.writeUInt32LE(rate * 4, 28);
        hdr.writeUInt16LE(4, 32);
        hdr.writeUInt16LE(16, 34);
        hdr.write("data", 36);
        hdr.writeUInt32LE(data.length, 40);
        await fs.writeFile(file, Buffer.concat([hdr, data]));
      };
      const dir = path.dirname(SOCK);
      const silenceWav = path.join(dir, "sevyn-dj-silence.wav");
      const beatWav = path.join(dir, "sevyn-dj-beat120.wav");
      await writeWav(silenceWav, 8, () => 0);
      // 120 BPM kick: a decaying 55 Hz burst + click every 0.5 s.
      await writeWav(beatWav, 16, (t) => {
        const phase = t % 0.5;
        let v = 1500 * Math.sin(2 * Math.PI * 220 * t);
        if (phase < 0.14)
          v += 20000 * Math.exp(-phase * 28) * Math.sin(2 * Math.PI * 55 * phase);
        if (phase < 0.005) v += 12000 * (1 - phase / 0.005);
        return v;
      });

      dj = await cmd(`DJLOAD B ${silenceWav}`);
      check(
        "dj: silence analyses to no BPM (honest, not invented)",
        dj.ok && dj.dj.decks[1].bpm === 0,
        JSON.stringify(dj.dj?.decks?.[1]),
      );
      const loopNoBpm = await cmd("DJLOOP B 4");
      check(
        "dj: loop without BPM refuses unsupported",
        !loopNoBpm.ok && loopNoBpm.code === "unsupported",
        JSON.stringify(loopNoBpm),
      );
      const syncNoBpm = await cmd("DJSYNC B");
      check(
        "dj: sync without BPM refuses unsupported",
        !syncNoBpm.ok && syncNoBpm.code === "unsupported",
        JSON.stringify(syncNoBpm),
      );

      dj = await cmd(`DJLOAD A ${beatWav}`);
      check(
        "dj: 120 BPM kick track analyses near 120 with confidence",
        dj.ok &&
          Math.abs(dj.dj.decks[0].bpm - 120) < 3 &&
          dj.dj.decks[0].bpmConfidence >= 0.18,
        `bpm ${dj.dj?.decks?.[0]?.bpm} conf ${dj.dj?.decks?.[0]?.bpmConfidence}`,
      );
      dj = await cmd(`DJLOAD B ${beatWav}`);
      check(
        "dj: deck B beat track also analyses",
        dj.ok && Math.abs(dj.dj.decks[1].bpm - 120) < 3,
        `bpm ${dj.dj?.decks?.[1]?.bpm}`,
      );
      const waveBeat = await cmd("DJWAVE A");
      check(
        "dj: DJWAVE beat peaks + bpm",
        waveBeat.ok &&
          waveBeat.wave.peaks.length === 240 &&
          Math.max(...waveBeat.wave.peaks) > 50 &&
          Math.abs(waveBeat.wave.bpm - 120) < 3,
      );

      // Hot cues: set at playhead, jump back, clear, explicit jump
      // on an empty pad is a clean idle.
      await cmd("DJPAUSE A");
      await cmd("DJSEEK A 3");
      dj = await cmd("DJHOTCUE A 1");
      check(
        "dj: hot cue 1 sets at playhead",
        dj.ok && Math.abs(dj.dj.decks[0].hotCues[0] - 3) < 0.1,
        JSON.stringify(dj.dj?.decks?.[0]?.hotCues),
      );
      await cmd("DJSEEK A 6");
      dj = await cmd("DJHOTCUE A 1");
      check(
        "dj: hot cue 1 jumps back",
        dj.ok && Math.abs(dj.dj.decks[0].positionSec - 3) < 0.2,
        `pos ${dj.dj?.decks?.[0]?.positionSec}`,
      );
      dj = await cmd("DJHOTCUE A 1 clear");
      check("dj: hot cue clear", dj.ok && dj.dj.decks[0].hotCues[0] === -1);
      const hotIdle = await cmd("DJHOTCUE A 1 jump");
      check(
        "dj: hot cue jump on empty pad is clean idle",
        !hotIdle.ok && hotIdle.code === "idle",
      );

      // Beat loop wraps the playhead inside the loop window.
      await cmd("DJPITCH A 0");
      await cmd("DJSEEK A 4");
      dj = await cmd("DJLOOP A 2");
      const loopStart = dj.dj.decks[0].loop.startSec;
      const loopEnd = dj.dj.decks[0].loop.endSec;
      check(
        "dj: 2-beat loop engages on the grid",
        dj.ok &&
          dj.dj.decks[0].loop.active &&
          dj.dj.decks[0].loop.beats === 2 &&
          Math.abs(loopEnd - loopStart - 1) < 0.05,
        JSON.stringify(dj.dj?.decks?.[0]?.loop),
      );
      await cmd("DJPLAY A");
      await sleep(1700);
      dj = await cmd("DJSTATUS");
      check(
        "dj: playhead wraps inside the loop",
        dj.dj.decks[0].playing &&
          dj.dj.decks[0].positionSec >= loopStart - 0.05 &&
          dj.dj.decks[0].positionSec < loopEnd + 0.05,
        `pos ${dj.dj.decks[0].positionSec} loop ${loopStart}-${loopEnd}`,
      );
      dj = await cmd("DJSEEK A 10");
      check("dj: seek outside the loop exits it", dj.ok && !dj.dj.decks[0].loop.active);
      const loopOor = await cmd("DJLOOP A 16");
      check(
        "dj: loop past track end refuses out-of-range",
        !loopOor.ok && loopOor.code === "out-of-range",
        JSON.stringify(loopOor),
      );
      await cmd("DJPAUSE A");

      // Sync: B pitched +5% (126 effective), A matches tempo.
      await cmd("DJPITCH B 5");
      dj = await cmd("DJSYNC A");
      check(
        "dj: sync tempo-matches A to B (+5%)",
        dj.ok && Math.abs(dj.dj.decks[0].pitchPct - 5) < 0.6 && dj.dj.decks[0].synced,
        `pitch ${dj.dj?.decks?.[0]?.pitchPct} synced ${dj.dj?.decks?.[0]?.synced}`,
      );
      await cmd("DJPITCH A 0");
      await cmd("DJPITCH B 0");
      await fs.rm(silenceWav, { force: true });
      await fs.rm(beatWav, { force: true });
    }

    // --- DJ completion: FX2/insert FX, key, mic, sampler, automix --
    {
      const dir2 = path.dirname(SOCK);
      const writeWav2 = async (file, seconds, gen) => {
        const rate = 48000;
        const frames = Math.floor(rate * seconds);
        const data = Buffer.alloc(frames * 4);
        for (let i = 0; i < frames; i++) {
          const v = Math.max(-32767, Math.min(32767, Math.round(gen(i / rate))));
          data.writeInt16LE(v, i * 4);
          data.writeInt16LE(v, i * 4 + 2);
        }
        const hdr = Buffer.alloc(44);
        hdr.write("RIFF", 0);
        hdr.writeUInt32LE(36 + data.length, 4);
        hdr.write("WAVEfmt ", 8);
        hdr.writeUInt32LE(16, 16);
        hdr.writeUInt16LE(1, 20);
        hdr.writeUInt16LE(2, 22);
        hdr.writeUInt32LE(rate, 24);
        hdr.writeUInt32LE(rate * 4, 28);
        hdr.writeUInt16LE(4, 32);
        hdr.writeUInt16LE(16, 34);
        hdr.write("data", 36);
        hdr.writeUInt32LE(data.length, 40);
        await fs.writeFile(file, Buffer.concat([hdr, data]));
      };
      // A-minor chord + kick: key detection must find A minor / 8A.
      const aminWav = path.join(dir2, "sevyn-dj-amin.wav");
      await writeWav2(aminWav, 8, (t) => {
        let v =
          6000 * Math.sin(2 * Math.PI * 110 * t) +
          5000 * Math.sin(2 * Math.PI * 130.81 * t) +
          4500 * Math.sin(2 * Math.PI * 164.81 * t) +
          4000 * Math.sin(2 * Math.PI * 220 * t);
        const ph = t % 0.5;
        if (ph < 0.14) v += 16000 * Math.exp(-ph * 28) * Math.sin(2 * Math.PI * 55 * ph);
        return v;
      });
      dj = await cmd(`DJLOAD B ${aminWav}`);
      check(
        "dj: key detection finds A minor / Camelot 8A",
        dj.ok &&
          dj.dj.decks[1].key === "A minor" &&
          dj.dj.decks[1].camelot === "8A" &&
          dj.dj.decks[1].keyConfidence > 0.2,
        JSON.stringify({
          key: dj.dj?.decks?.[1]?.key,
          camelot: dj.dj?.decks?.[1]?.camelot,
          conf: dj.dj?.decks?.[1]?.keyConfidence,
        }),
      );
      await cmd("DJPLAY B");
      await sleep(400);

      for (const fx of [
        "DJFX phaser A 80 0.5",
        "DJFX gate B 100 4 beat 0.25",
        "DJFX crush BOTH 70 4",
        "DJFX echo A 60 375 beat 3/4",
      ]) {
        dj = await cmd(fx);
        check(
          `dj: insert/beat FX ${fx.split(" ")[1]}`,
          dj.ok && dj.dj.fx.type === fx.split(" ")[1],
          JSON.stringify(dj.dj?.fx),
        );
        await sleep(200);
      }
      check(
        "dj: beat division stored (3/4)",
        Math.abs(dj.dj.fx.beatDiv - 0.75) < 0.01,
        JSON.stringify(dj.dj.fx),
      );
      const badDiv = await cmd("DJFX echo A 60 375 beat 0.3");
      check(
        "dj: bad beat division is clean bad-argument",
        !badDiv.ok && badDiv.code === "bad-argument",
      );
      dj = await cmd("DJFX2 reverb B 40 60");
      check(
        "dj: second FX unit independent",
        dj.ok && dj.dj.fx2.type === "reverb" && dj.dj.fx.type === "echo",
        JSON.stringify({ fx: dj.dj?.fx, fx2: dj.dj?.fx2 }),
      );
      await cmd("DJFX off");
      await cmd("DJFX2 off");

      // Key-lock + key shift: effective key moves, tempo independent.
      dj = await cmd("DJKEYLOCK B on");
      check("dj: key-lock on", dj.ok && dj.dj.decks[1].keyLock);
      dj = await cmd("DJKEYSHIFT B 2");
      check(
        "dj: key shift +2 -> B minor / 10A effective",
        dj.ok &&
          dj.dj.decks[1].keyShift === 2 &&
          dj.dj.decks[1].effectiveKey === "B minor" &&
          dj.dj.decks[1].effectiveCamelot === "10A",
        JSON.stringify(dj.dj?.decks?.[1]?.effectiveKey),
      );
      await cmd("DJPITCH B 20");
      await sleep(600);
      dj = await cmd("DJSTATUS");
      check(
        "dj: key-locked deck still plays at pitched tempo",
        dj.dj.decks[1].playing && dj.dj.peak > 0,
        `pos ${dj.dj.decks[1].positionSec} peak ${dj.dj.peak}`,
      );
      await cmd("DJPITCH B 0");
      await cmd("DJKEYSHIFT B reset");
      await cmd("DJKEYLOCK B off");
      dj = await cmd("DJKEY B C major");
      check(
        "dj: manual key override",
        dj.ok &&
          dj.dj.decks[1].key === "C major" &&
          dj.dj.decks[1].camelot === "8B" &&
          dj.dj.decks[1].keyManual,
      );

      // Jog / nudge / slip / reverse / quantize / beatgrid / beatjump
      const posBeforeJog = (await cmd("DJSTATUS")).dj.decks[1].positionSec;
      dj = await cmd("DJJOG B 0.5");
      check("dj: jog throw accepted", dj.ok);
      await sleep(500);
      dj = await cmd("DJSTATUS");
      check(
        "dj: jog lands ahead of plain playback",
        dj.dj.decks[1].positionSec > posBeforeJog + 0.7,
        `was ${posBeforeJog}, now ${dj.dj.decks[1].positionSec}`,
      );
      dj = await cmd("DJNUDGE B 10 300");
      check(
        "dj: nudge bends tempo",
        dj.ok && Math.abs(dj.dj.decks[1].nudgePct - 10) < 0.01,
      );
      dj = await cmd("DJSLIP B on");
      check("dj: slip armed", dj.ok && dj.dj.decks[1].slip);
      dj = await cmd("DJREVERSE B on");
      const revPos = dj.dj.decks[1].positionSec;
      check(
        "dj: reverse engages with slip active",
        dj.ok && dj.dj.decks[1].reverse && dj.dj.decks[1].slipActive,
      );
      await sleep(600);
      dj = await cmd("DJSTATUS");
      check(
        "dj: reverse moves playhead backwards",
        dj.dj.decks[1].positionSec < revPos - 0.2,
        `was ${revPos}, now ${dj.dj.decks[1].positionSec}`,
      );
      dj = await cmd("DJREVERSE B off");
      check(
        "dj: reverse off returns to slip timeline",
        dj.ok && !dj.dj.decks[1].slipActive && dj.dj.decks[1].positionSec > revPos,
        `pos ${dj.dj.decks[1].positionSec} slip was ${revPos}`,
      );
      await cmd("DJSLIP B off");
      dj = await cmd("DJQUANTIZE B on");
      check("dj: quantize on", dj.ok && dj.dj.decks[1].quantize);
      await cmd("DJQUANTIZE B off");
      dj = await cmd("DJBEATGRID B set 120 0.1");
      check(
        "dj: beatgrid manual set",
        dj.ok &&
          dj.dj.decks[1].bpm === 120 &&
          Math.abs(dj.dj.decks[1].beatOffsetSec - 0.1) < 0.01 &&
          dj.dj.decks[1].gridManual,
      );
      dj = await cmd("DJBEATGRID B halve");
      check("dj: beatgrid halve", dj.ok && dj.dj.decks[1].bpm === 60);
      await cmd("DJBEATGRID B double");
      const jumpFrom = (await cmd("DJSTATUS")).dj.decks[1].positionSec;
      dj = await cmd("DJBEATJUMP B 4");
      check(
        "dj: beat jump +4 beats at 120 BPM = +2s",
        dj.ok && Math.abs(dj.dj.decks[1].positionSec - (jumpFrom + 2)) < 0.3,
        `from ${jumpFrom} to ${dj.dj.decks[1].positionSec}`,
      );
      // Manual loop in/out/move
      await cmd("DJSEEK B 2");
      dj = await cmd("DJLOOP B in");
      check("dj: loop-in set", dj.ok && Math.abs(dj.dj.decks[1].loop.inSec - 2) < 0.1);
      await cmd("DJSEEK B 4");
      dj = await cmd("DJLOOP B out");
      check(
        "dj: manual loop engages",
        dj.ok &&
          dj.dj.decks[1].loop.active &&
          Math.abs(dj.dj.decks[1].loop.endSec - 4) < 0.1,
        JSON.stringify(dj.dj.decks[1].loop),
      );
      dj = await cmd("DJLOOP B move 2");
      check(
        "dj: loop move +2 beats",
        dj.ok && Math.abs(dj.dj.decks[1].loop.startSec - 3) < 0.1,
        JSON.stringify(dj.dj.decks[1].loop),
      );
      await cmd("DJLOOP B off");
      await cmd("DJPAUSE B");

      // Mic talkover channel (null capture = silence, real frames)
      dj = await cmd("DJMIC on");
      check(
        "dj: mic channel on",
        dj.ok && dj.dj.mic.on && dj.dj.mic.talkover,
        JSON.stringify(dj.dj?.mic),
      );
      await cmd("DJMIC level 120");
      dj = await cmd("DJMIC duck 80");
      check(
        "dj: mic level/duck set",
        dj.ok && dj.dj.mic.level === 120 && dj.dj.mic.duck === 80,
      );
      await sleep(700);
      dj = await cmd("DJSTATUS");
      check(
        "dj: mic frames flow from capture, ducking tracks envelope",
        dj.dj.mic.frames > 10000 &&
          dj.dj.mic.ducking >= 0 &&
          dj.dj.mic.ducking <= 0.8 &&
          (dj.dj.mic.peak <= 0.02 || dj.dj.mic.ducking > 0),
        JSON.stringify(dj.dj.mic),
      );
      const recBusy = await cmd(`RECORD ${path.join(dir2, "sevyn-dj-busy.wav")}`);
      check(
        "dj: RECORD busy while DJ mic holds capture",
        !recBusy.ok && recBusy.code === "busy",
        JSON.stringify(recBusy),
      );
      dj = await cmd("DJMIC off");
      check("dj: mic channel off", dj.ok && !dj.dj.mic.on);

      // Sampler / cart pads
      const sampleWav = path.join(dir2, "sevyn-dj-sample.wav");
      await writeWav2(
        sampleWav,
        1,
        (t) => 12000 * Math.sin(2 * Math.PI * 440 * t) * Math.exp(-t * 4),
      );
      const emptyPlay = await cmd("DJSAMPLER play 3");
      check(
        "dj: sampler empty slot play is clean idle",
        !emptyPlay.ok && emptyPlay.code === "idle",
      );
      dj = await cmd(`DJSAMPLER load 1 ${sampleWav}`);
      check(
        "dj: sampler slot loads user sample",
        dj.ok &&
          dj.dj.sampler.slots[0].loaded &&
          Math.abs(dj.dj.sampler.slots[0].durationSec - 1) < 0.1,
        JSON.stringify(dj.dj.sampler.slots[0]),
      );
      await cmd("DJSAMPLER mode 1 loop");
      dj = await cmd("DJSAMPLER play 1");
      check(
        "dj: sampler plays (loop mode)",
        dj.ok && dj.dj.sampler.slots[0].playing && dj.dj.sampler.slots[0].loop,
      );
      await sleep(400);
      dj = await cmd("DJSAMPLER stop all");
      check("dj: sampler stop all", dj.ok && !dj.dj.sampler.slots[0].playing);
      dj = await cmd("DJSAMPLER clear 1");
      check("dj: sampler clear", dj.ok && !dj.dj.sampler.slots[0].loaded);

      // Dynamics + meters + PFL
      dj = await cmd("DJLIMITER on -1");
      check(
        "dj: limiter on with ceiling",
        dj.ok && dj.dj.dynamics.limiter.on && dj.dj.dynamics.limiter.ceilingDb === -1,
      );
      dj = await cmd("DJCOMP on -18 3");
      check(
        "dj: compressor on",
        dj.ok && dj.dj.dynamics.compressor.on && dj.dj.dynamics.compressor.ratio === 3,
      );
      dj = await cmd("DJAGC on -14");
      check("dj: AGC on", dj.ok && dj.dj.dynamics.agc.on);
      await cmd("DJPLAY B");
      await sleep(500);
      dj = await cmd("DJSTATUS");
      check(
        "dj: meters report master/deck levels",
        dj.dj.meters.masterPeak > 0 &&
          dj.dj.meters.deckPeak[1] > 0 &&
          dj.dj.meters.masterRms > 0,
        JSON.stringify(dj.dj.meters),
      );
      dj = await cmd("DJPFL A");
      check(
        "dj: PFL solos deck A on monitor only",
        dj.ok &&
          dj.dj.pfl.deck === "A" &&
          dj.dj.pfl.active &&
          dj.dj.pfl.broadcastUnaffected,
        JSON.stringify(dj.dj.pfl),
      );
      await cmd("DJPFL off");
      await cmd("DJCOMP off");
      await cmd("DJAGC off");

      // Mix recording: stereo WAV of the mix bus
      const mixWav = path.join(dir2, "sevyn-dj-mix.wav");
      await fs.rm(mixWav, { force: true });
      dj = await cmd(`DJRECORD ${mixWav}`);
      check("dj: mix record starts", dj.ok && dj.dj.record.active);
      const recAgain = await cmd(`DJRECORD ${mixWav}`);
      check("dj: second mix record is busy", !recAgain.ok && recAgain.code === "busy");
      await sleep(800);
      dj = await cmd("DJRECORD off");
      check(
        "dj: mix record stops with frames",
        dj.ok && !dj.dj.record.active && dj.dj.record.frames > 20000,
        JSON.stringify(dj.dj.record),
      );
      const mixBytes = await fs.readFile(mixWav);
      check(
        "dj: mix WAV is stereo 48k with finalized header",
        mixBytes.readUInt16LE(22) === 2 &&
          mixBytes.readUInt32LE(24) === 48000 &&
          mixBytes.readUInt32LE(40) === dj.dj.record.frames * 4 &&
          mixBytes.length === 44 + dj.dj.record.frames * 4,
        `bytes ${mixBytes.length} frames ${dj.dj.record.frames}`,
      );
      const recExists = await cmd(`DJRECORD ${mixWav}`);
      check(
        "dj: mix record refuses overwrite",
        !recExists.ok && recExists.code === "already-exists",
      );
      await fs.rm(mixWav, { force: true });
      await cmd("DJPAUSE B");

      // History
      const hist = await cmd("DJHISTORY");
      check(
        "dj: set history records played tracks with key",
        hist.ok && hist.history.some((h) => h.path === aminWav && h.deck === "B"),
        JSON.stringify(hist.history?.slice(-2)),
      );

      // Per-track persistence: cue/hotcue/grid/key survive reload
      await cmd("DJSEEK B 3");
      await cmd("DJCUE B 3");
      await cmd("DJHOTCUE B 2 set");
      await cmd("DJKEYSHIFT B 1");
      dj = await cmd("DJUNLOAD B");
      check("dj: unload before persistence reload", dj.ok);
      dj = await cmd(`DJLOAD B ${aminWav}`);
      check(
        "dj: cues/grid/key/key-shift restored on reload",
        dj.ok &&
          dj.dj.decks[1].persisted &&
          Math.abs(dj.dj.decks[1].cueSec - 3) < 0.05 &&
          Math.abs(dj.dj.decks[1].hotCues[1] - 3) < 0.05 &&
          dj.dj.decks[1].bpm === 120 &&
          dj.dj.decks[1].key === "C major" &&
          dj.dj.decks[1].keyShift === 1,
        JSON.stringify({
          cue: dj.dj.decks[1].cueSec,
          hot: dj.dj.decks[1].hotCues,
          bpm: dj.dj.decks[1].bpm,
          key: dj.dj.decks[1].key,
          shift: dj.dj.decks[1].keyShift,
        }),
      );
      await cmd("DJKEYSHIFT B reset");
      dj = await cmd("DJTRACK B forget");
      check("dj: track forget", dj.ok && !dj.dj.decks[1].persisted);
      await cmd("DJUNLOAD B");
      dj = await cmd(`DJLOAD B ${aminWav}`);
      check(
        "dj: forgotten track reloads with fresh analysis",
        dj.ok &&
          !dj.dj.decks[1].persisted &&
          dj.dj.decks[1].key === "A minor" &&
          dj.dj.decks[1].hotCues.every((h) => h === -1),
        JSON.stringify({
          key: dj.dj.decks[1].key,
          hot: dj.dj.decks[1].hotCues,
        }),
      );

      // Automix: queue auto-load/crossfade + jingle insertion
      const t1 = path.join(dir2, "sevyn-dj-auto1.wav");
      const t2 = path.join(dir2, "sevyn-dj-auto2.wav");
      const jingle = path.join(dir2, "sevyn-dj-jingle.wav");
      await writeWav2(t1, 3, (t) => 9000 * Math.sin(2 * Math.PI * 220 * t));
      await writeWav2(t2, 3, (t) => 9000 * Math.sin(2 * Math.PI * 330 * t));
      await writeWav2(
        jingle,
        1,
        (t) => 9000 * Math.sin(2 * Math.PI * 880 * t) * Math.exp(-t * 1.5),
      );
      await cmd("DJHISTORY clear");
      await cmd("DJAUTOMIX crossfade 0.5");
      await cmd(`DJAUTOMIX jingle ${jingle}`);
      await cmd("DJAUTOMIX jingle-every 1");
      await cmd(`DJAUTOQUEUE add ${t1}`);
      dj = await cmd(`DJAUTOQUEUE add ${t2}`);
      check(
        "dj: automix queue holds tracks",
        dj.ok && dj.dj.automix.queueLength === 2,
        JSON.stringify(dj.dj.automix.queue),
      );
      dj = await cmd("DJAUTOMIX on");
      check("dj: automix on", dj.ok && dj.dj.automix.on);
      let autoDone = false;
      for (let i = 0; i < 160 && !autoDone; i++) {
        await sleep(100);
        dj = await cmd("DJSTATUS");
        if (dj.dj.automix.state === "idle" && i > 20) autoDone = true;
      }
      const autoHist = (await cmd("DJHISTORY")).history.map((h) => path.basename(h.path));
      check(
        "dj: automix plays queue with jingle between tracks",
        autoDone &&
          JSON.stringify(autoHist) ===
            JSON.stringify([path.basename(t1), path.basename(jingle), path.basename(t2)]),
        `done ${autoDone} hist ${autoHist.join(",")} state ${dj.dj.automix.state}`,
      );
      dj = await cmd("DJAUTOMIX off");
      check("dj: automix off", dj.ok && !dj.dj.automix.on);
      // Station URL queue items carry a token for preload auth;
      // the token is stored per item and never reported.
      dj = await cmd(
        "DJAUTOQUEUE add https://music.sevynos.org/api/tracks/9/file secrettok",
      );
      check(
        "dj: autoqueue URL token stored, never in status",
        dj.ok &&
          dj.dj.automix.queueLength === 1 &&
          dj.dj.automix.queue[0].path === "https://music.sevynos.org/api/tracks/9/file" &&
          !JSON.stringify(dj).includes("secrettok"),
        JSON.stringify(dj.dj.automix.queue),
      );
      dj = await cmd("DJAUTOQUEUE clear");
      check("dj: autoqueue clear", dj.ok && dj.dj.automix.queueLength === 0);
      await fs.rm(aminWav, { force: true });
      await fs.rm(sampleWav, { force: true });
      await fs.rm(t1, { force: true });
      await fs.rm(t2, { force: true });
      await fs.rm(jingle, { force: true });
    }

    // Echo-out: decks fade and pause, echo tail rings.
    await cmd("DJPLAY B");
    dj = await cmd("DJPAD echo-out");
    check(
      "dj: echo-out engages echo FX",
      dj.ok && dj.dj.fx.type === "echo" && dj.dj.fx.assign === "BOTH",
    );
    await sleep(2000);
    dj = await cmd("DJSTATUS");
    check(
      "dj: echo-out pauses decks after fade",
      !dj.dj.decks[0].playing && !dj.dj.decks[1].playing,
    );
    await cmd("DJFX off");

    // STATUS carries the dj object; PLAY takes the output back.
    s = await cmd("STATUS");
    check(
      "dj: STATUS embeds dj state (backward compatible)",
      s.ok && s.dj && s.dj.decks[0].loaded === true,
    );
    await cmd("DJPLAY A");
    r = await cmd(`PLAY ${path.join(FIXTURES, "clip.wav")}`);
    check("dj: PLAY still works after DJ", r.ok && r.playing);
    dj = await cmd("DJSTATUS");
    check("dj: PLAY stops DJ decks", !dj.dj.decks[0].playing);
    await cmd("STOP");

    dj = await cmd("DJSTOP");
    check("dj: DJSTOP ok, decks stay loaded", dj.ok && dj.dj.decks[0].loaded);
    dj = await cmd("DJUNLOAD A");
    check("dj: unload A", dj.ok && !dj.dj.decks[0].loaded);
    dj = await cmd("DJUNLOAD B");
    check("dj: unload B", dj.ok && !dj.dj.decks[1].loaded);
    check(
      "dj: unload clears bpm/hot cues/loop",
      dj.dj.decks[1].bpm === 0 &&
        !dj.dj.decks[1].loop.active &&
        dj.dj.decks[1].hotCues.every((h) => h === -1),
    );
    const waveEmpty = await cmd("DJWAVE B");
    check(
      "dj: DJWAVE empty deck is clean idle",
      !waveEmpty.ok && waveEmpty.code === "idle",
    );
    await fs.rm(djWav, { force: true });
  }

  // --- shutdown ----------------------------------------------------------
  const bye = await cmd("SHUTDOWN");
  check("shutdown: ok", bye.ok);
  client.end();
  const code = await Promise.race([exited, sleep(5000).then(() => "timeout")]);
  check("audiod exits cleanly after SHUTDOWN", code === 0, `exit ${code}`);
  if (code !== 0) proc.kill("SIGKILL");

  console.log(
    failures === 0 ? "AUDIOD HARNESS: ALL PASS" : `AUDIOD HARNESS: ${failures} FAILURES`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("HARNESS CRASH", e);
  process.exit(1);
});
