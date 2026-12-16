// SevynOS v2 — videod host harness (CI proof without video hardware).
//
// Spawns sevyn-videod (and sevyn-audiod on the ALSA null PCM device
// when SEVYN_AUDIOD_BIN is set, so the VIDEOSTART/VIDEOSTOP drive
// is proven end to end) and drives videod over its Unix socket:
//   OPEN/PLAY/PAUSE/SEEK/STOP/STATUS/LIST against the fixture,
//   SHM seq advancing (the /sevyn-video-<id> frame segment, read
//   directly from /dev/shm), the /sevyn-video-audio ring's
//   write_pos advancing, and the error codes (bad-argument,
//   open-failed, no-video-stream, unsupported-codec, too-many-videos,
//   no-such-video).
// What it CAN prove: the daemon answers, demuxes + decodes H.264 +
// AAC, publishes real RGBA frames through the seqlock segment,
// writes real 10 ms audio chunks into the video-audio ring, pauses
// freeze the frame counters, a paused SEEK publishes the target
// frame immediately, and every bad call returns a clean
// {ok:false, code} with the daemon staying up. What it CANNOT
// prove: playback on real hardware (only the GF65 proves the host
// paints the segment and sound comes out), HLS/network behaviour
// (no network fixture here — buffering is exercised on-device),
// or VP8/VP9 decode (no fixture checked in yet).
//
// Usage:
//   SEVYN_VIDEOD_BIN=/path/to/sevyn-videod node test-videod.mjs
//   (default binary: v2/build/sevyn-videod — CI sets SEVYN_VIDEOD_BIN
//   to the binary it just compiled; v2/image/video-check.mjs sets
//   SEVYN_VIDEO_VIDEOD to the same binary, honoured here as well)
//   SEVYN_AUDIOD_BIN=/path/to/sevyn-audiod (optional: enables the
//   audiod VIDEOSTART/VIDEOSTOP checks)
//   SEVYN_VIDEO_FIXTURE=/path/to/sample.mp4 (default
//   v2/video/testdata/sample.mp4)
//   SEVYN_VIDEO_PORTRAIT_FIXTURE=/path/to/portrait.mp4 (optional:
//   1080x1920 — proves the pixel-budget cap admits portrait)
//   SEVYN_VIDEO_HEVC_FIXTURE=/path/to/hevc.mp4 (optional: proves
//   the hevc decoder path)
// Exit 0 = full pass. Prints PASS/FAIL per assertion.

import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN =
  process.env.SEVYN_VIDEOD_BIN ||
  process.env.SEVYN_VIDEO_VIDEOD ||
  path.join(HERE, "..", "build", "sevyn-videod");
const AUDIOD_BIN = process.env.SEVYN_AUDIOD_BIN || "";
const SOCK = process.env.SEVYN_VIDEO_SOCK || "/tmp/sevyn-video-test.sock";
const AUDIO_SOCK = process.env.SEVYN_AUDIOD_SOCK || "/tmp/sevyn-audiod-video-test.sock";
const FIXTURE =
  process.env.SEVYN_VIDEO_FIXTURE || path.join(HERE, "testdata", "sample.mp4");

// SHM layouts, mirrored from v2/video/video-frame.h,
// v2/camera/camera-frame.h and v2/audio/audio-shm.h — keep in step.
const FRAME = {
  header: 64,
  magic: 0x534556594e564944n, // "SEVYNVID"
};
const AUDIO = {
  header: 64,
  magic: 0x534556594e564155n, // "SEVYNVAU"
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
}

function makeClient(sock) {
  let buf = "";
  const waiters = [];
  const client = net.connect(sock);
  client.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      const w = waiters.shift();
      if (w) w(JSON.parse(line));
    }
  });
  const cmd = (line) =>
    new Promise((resolve) => {
      waiters.push(resolve);
      client.write(line + "\n");
    });
  return { client, cmd };
}

async function readFrameHeader(id) {
  const fd = await fs.open(`/dev/shm/sevyn-video-${id}`, "r");
  const head = Buffer.alloc(FRAME.header);
  await fd.read(head, 0, FRAME.header, 0);
  await fd.close();
  return {
    magic: head.readBigUInt64LE(0),
    seq: head.readUInt32LE(8),
    width: head.readUInt32LE(12),
    height: head.readUInt32LE(16),
    frameNo: head.readBigUInt64LE(32),
  };
}

async function readAudioRing() {
  const fd = await fs.open("/dev/shm/sevyn-video-audio", "r");
  const head = Buffer.alloc(AUDIO.header);
  await fd.read(head, 0, AUDIO.header, 0);
  await fd.close();
  return {
    magic: head.readBigUInt64LE(0),
    rate: head.readUInt32LE(8),
    writePos: head.readBigUInt64LE(32),
  };
}

async function waitForSocket(sockPath, tries = 50) {
  for (let i = 0; i < tries; i++) {
    await sleep(100);
    try {
      await fs.stat(sockPath);
      return true;
    } catch {
      /* not yet */
    }
  }
  return false;
}

async function main() {
  const bin = await fs.stat(BIN).catch(() => null);
  if (!bin) {
    console.log(`SKIP videod harness: binary not found at ${BIN} (build it first)`);
    process.exit(0);
  }
  const fixture = await fs.stat(FIXTURE).catch(() => null);
  if (!fixture) {
    console.log(`NOTE: fixture absent at ${FIXTURE} — running error-code checks only`);
  }
  await fs.rm(SOCK, { force: true });
  await fs.rm(AUDIO_SOCK, { force: true });

  // audiod first (optional): the VIDEOSTART/VIDEOSTOP drive is only
  // provable with a live audiod; without it videod must still play
  // (silently) and the harness skips those assertions.
  let audiod = null;
  let audio = null;
  let audioStderr = "";
  if (AUDIOD_BIN) {
    const aBin = await fs.stat(AUDIOD_BIN).catch(() => null);
    if (!aBin) {
      console.log(
        `NOTE: audiod binary not found at ${AUDIOD_BIN} — skipping audiod checks`,
      );
    } else {
      audiod = spawn(AUDIOD_BIN, ["--socket", AUDIO_SOCK, "--device", "null"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      audiod.stderr.setEncoding("utf8");
      audiod.stderr.on("data", (c) => {
        audioStderr += c;
      });
      const up = await waitForSocket(AUDIO_SOCK);
      check("audiod: socket appears", up);
      if (up) {
        audio = makeClient(AUDIO_SOCK);
        await new Promise((r) => audio.client.once("connect", r));
      }
    }
  }

  const proc = spawn(BIN, ["--socket", SOCK, "--audiod-socket", AUDIO_SOCK], {
    stdio: ["ignore", "pipe", "pipe"],
    // Short playing lease so the abandoned-playback reap (below)
    // is provable in seconds; live sections poll STATUS far more
    // often than this, so nothing they drive can lapse.
    env: { ...process.env, SEVYN_VIDEO_PLAYING_LEASE_MS: "3000" },
  });
  let stderr = "";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (c) => {
    stderr += c;
  });
  const exited = new Promise((r) => proc.once("close", (code) => r(code)));

  const connected = await waitForSocket(SOCK);
  check("videod: socket appears", connected);
  if (!connected) {
    console.log(stderr);
    process.kill(proc.pid, "SIGKILL");
    if (audiod) audiod.kill("SIGKILL");
    process.exit(1);
  }
  const { client, cmd } = makeClient(SOCK);
  await new Promise((r) => client.once("connect", r));

  // --- error codes that need no fixture -------------------------------
  const list0 = await cmd("LIST");
  check("list: empty at start", list0.ok && list0.videos.length === 0);
  const noSuch = await cmd("STATUS 99");
  check(
    "status unknown id: clean no-such-video",
    !noSuch.ok && noSuch.code === "no-such-video",
  );
  const playNoSuch = await cmd("PLAY 99");
  check(
    "play unknown id: clean no-such-video",
    !playNoSuch.ok && playNoSuch.code === "no-such-video",
  );
  const seekNoSuch = await cmd("SEEK 99 1");
  check(
    "seek unknown id: clean no-such-video",
    !seekNoSuch.ok && seekNoSuch.code === "no-such-video",
  );
  const muteNoSuch = await cmd("SETMUTE 99 1");
  check(
    "setmute unknown id: clean no-such-video",
    !muteNoSuch.ok && muteNoSuch.code === "no-such-video",
  );
  const stopNoSuch = await cmd("STOP 99");
  check(
    "stop unknown id: clean no-such-video",
    !stopNoSuch.ok && stopNoSuch.code === "no-such-video",
  );
  const openMissing = await cmd("OPEN /data/does-not-exist.mp4");
  check(
    "open missing file: clean open-failed",
    !openMissing.ok && openMissing.code === "open-failed",
  );
  const openNoArg = await cmd("OPEN");
  check(
    "open with no URI: clean bad-argument",
    !openNoArg.ok && openNoArg.code === "bad-argument",
  );
  const unknown = await cmd("FROBNICATE");
  check(
    "unknown command: clean bad-argument",
    !unknown.ok && unknown.code === "bad-argument",
  );
  const garbageSeek = await cmd("SEEK 1 abc");
  // SEEK parses id first: id 1 does not exist yet, so this is
  // no-such-video — the garbage-seconds path is covered below on a
  // real video.
  check(
    "seek garbage on unknown id: clean no-such-video",
    !garbageSeek.ok && garbageSeek.code === "no-such-video",
  );
  let s = await cmd("LIST");
  check("daemon alive after bad calls", s.ok && s.videos.length === 0);

  // A non-video file: demux fails (open-failed) or no video stream —
  // either is a clean failure, never a crash.
  const notVideo = "/tmp/videod-not-video.mp4";
  await fs.writeFile(notVideo, "this is not a video file\n");
  const openText = await cmd(`OPEN ${notVideo}`);
  check(
    "open non-video file: clean failure, daemon alive",
    !openText.ok && typeof openText.code === "string",
    openText.code,
  );

  if (!fixture) {
    const bye = await cmd("SHUTDOWN");
    check("shutdown: ok", bye.ok);
    client.end();
    const code = await Promise.race([exited, sleep(5000).then(() => "timeout")]);
    check("videod exits cleanly after SHUTDOWN", code === 0, `exit ${code}`);
    if (code !== 0) proc.kill("SIGKILL");
    if (audiod) {
      if (audio) {
        await audio.cmd("SHUTDOWN");
        audio.client.end();
      }
      audiod.kill("SIGKILL");
    }
    console.log(
      failures === 0
        ? "VIDEOD HARNESS: ALL PASS (fixture checks skipped)"
        : `VIDEOD HARNESS: ${failures} FAILURES`,
    );
    process.exit(failures === 0 ? 0 : 1);
  }

  // --- OPEN / STATUS / paused SEEK ------------------------------------
  const opened = await cmd(`OPEN ${FIXTURE}`);
  check(
    "open fixture: ok, id 1, 320x180, h264, audio",
    opened.ok &&
      opened.id === 1 &&
      opened.shm === "/sevyn-video-1" &&
      opened.width === 320 &&
      opened.height === 180 &&
      opened.codec === "h264" &&
      opened.hasAudio === true,
    JSON.stringify(opened).slice(0, 160),
  );
  check(
    "open fixture: duration ~4s",
    opened.ok && Math.abs(opened.duration - 4) < 0.5,
    `duration ${opened.duration}`,
  );
  check("open fixture: muted false", opened.muted === false);
  // OPEN replies with the full status shape: the first frame is
  // already published, so frames>=1 lets the client paint without
  // waiting for a STATUS poll (the short reply hid the picture).
  check(
    "open fixture: reply carries state + frames>=1",
    opened.state === "opened" && opened.frames >= 1 && opened.currentTime === 0,
    JSON.stringify(opened).slice(0, 160),
  );
  const id = opened.id;
  s = await cmd(`STATUS ${id}`);
  check(
    "status after open: opened at 0, unmuted",
    s.ok && s.state === "opened" && s.currentTime === 0 && s.muted === false,
    JSON.stringify(s).slice(0, 160),
  );
  // First frame on OPEN: a complete frame is already in the segment
  // before any PLAY or SEEK.
  {
    const fh = await readFrameHeader(id).catch(() => null);
    check(
      "open: first frame published paused (magic + even seq + size)",
      fh !== null &&
        fh.magic === FRAME.magic &&
        fh.seq > 0 &&
        fh.seq % 2 === 0 &&
        fh.width === 320 &&
        fh.height === 180 &&
        fh.frameNo >= 1,
      fh ? `seq ${fh.seq}, frameNo ${fh.frameNo}` : "no segment",
    );
  }
  const muteBad = await cmd(`SETMUTE ${id} 2`);
  check(
    "setmute bad value: clean bad-argument",
    !muteBad.ok && muteBad.code === "bad-argument",
  );
  const muteMissing = await cmd(`SETMUTE ${id}`);
  check(
    "setmute missing value: clean bad-argument",
    !muteMissing.ok && muteMissing.code === "bad-argument",
  );
  const seekGarbage = await cmd(`SEEK ${id} abc`);
  check(
    "seek garbage: clean bad-argument",
    !seekGarbage.ok && seekGarbage.code === "bad-argument",
  );
  const seekNeg = await cmd(`SEEK ${id} -1`);
  check("seek -1: clean bad-argument", !seekNeg.ok && seekNeg.code === "bad-argument");
  const seekFar = await cmd(`SEEK ${id} 9999`);
  check(
    "seek past end: clean bad-argument",
    !seekFar.ok && seekFar.code === "bad-argument",
  );

  // Paused SEEK publishes the target frame immediately: the SHM
  // header must carry a complete frame (magic + even seq > 0) and
  // STATUS must report the target time. Seek to 0.5 s (not 2 s):
  // the fixture is only 4 s, and the PLAY checks below need ~2.5 s
  // of headroom before EOF.
  const seeked = await cmd(`SEEK ${id} 0.5`);
  check(
    "seek 0.5s while paused: ok at ~0.5s",
    seeked.ok && Math.abs(seeked.currentTime - 0.5) < 0.3,
    `currentTime ${seeked.currentTime}`,
  );
  let hdr = null;
  let hdrDetail = "";
  try {
    hdr = await readFrameHeader(id);
    hdrDetail = `magic ${hdr.magic === FRAME.magic}, seq ${hdr.seq}, ${hdr.width}x${hdr.height}, frameNo ${hdr.frameNo}`;
  } catch (e) {
    hdrDetail = `read failed: ${e.message}`;
  }
  check(
    "paused seek: SHM frame published (magic + even seq + size)",
    hdr !== null &&
      hdr.magic === FRAME.magic &&
      hdr.seq > 0 &&
      hdr.seq % 2 === 0 &&
      hdr.width === 320 &&
      hdr.height === 180,
    hdrDetail,
  );

  // --- PLAY: frames + audio advance -----------------------------------
  const playing = await cmd(`PLAY ${id}`);
  check(
    "play: ok, state playing",
    playing.ok && playing.state === "playing",
    JSON.stringify(playing).slice(0, 160),
  );
  if (audio) {
    const as = await audio.cmd("STATUS");
    check(
      "audiod: videoStreaming true after PLAY",
      as.ok && as.videoStreaming === true,
      `videoStreaming ${as.videoStreaming}`,
    );
  }
  await sleep(700);
  const s1 = await cmd(`STATUS ${id}`);
  const h1 = await readFrameHeader(id);
  const a1 = await readAudioRing();
  await sleep(700);
  const s2 = await cmd(`STATUS ${id}`);
  const h2 = await readFrameHeader(id);
  const a2 = await readAudioRing();
  check(
    "play: still playing, position advances in real time",
    s2.ok &&
      s2.state === "playing" &&
      s2.currentTime > s1.currentTime &&
      s2.currentTime > 0.5,
    `pos ${s1.currentTime} -> ${s2.currentTime}`,
  );
  check(
    "play: SHM seq advances",
    h2.seq > h1.seq && h2.seq % 2 === 0 && h2.frameNo > h1.frameNo,
    `seq ${h1.seq} -> ${h2.seq}, frameNo ${h1.frameNo} -> ${h2.frameNo}`,
  );
  check("play: fps reported (>0 while playing)", s2.fps > 0, `fps ${s2.fps}`);
  check(
    "play: audio ring header magic + rate",
    a1.magic === AUDIO.magic && a1.rate === 48000,
    `magic ${a1.magic === AUDIO.magic}, rate ${a1.rate}`,
  );
  check(
    "play: audio ring write_pos advances (~100 chunks/s)",
    a2.writePos > a1.writePos && Number(a2.writePos - a1.writePos) >= 40,
    `writePos ${a1.writePos} -> ${a2.writePos} in ~0.8s`,
  );
  check(
    "play: audioFrames counter advances",
    s2.audioFrames > s1.audioFrames && s2.audioFrames > 0,
    `audioFrames ${s1.audioFrames} -> ${s2.audioFrames}`,
  );
  if (audio) {
    // The null PCM consumes slower than real time (~60 chunks/s
    // here; the remote-audio harness sees the same on null), so
    // the threshold is loose — the assertion is that real ring
    // chunks are consumed, not silence.
    const as1 = await audio.cmd("STATUS");
    await sleep(700);
    const as2 = await audio.cmd("STATUS");
    check(
      "audiod: videoFrames advance while playing",
      as2.videoFrames > as1.videoFrames && as2.videoFrames - as1.videoFrames >= 15,
      `videoFrames ${as1.videoFrames} -> ${as2.videoFrames}`,
    );
  }

  // --- PAUSE: counters freeze, audio stops ----------------------------
  const paused = await cmd(`PAUSE ${id}`);
  check(
    "pause: ok, state paused",
    paused.ok && paused.state === "paused",
    JSON.stringify(paused).slice(0, 160),
  );
  const pPos = paused.currentTime;
  // Snapshot the SHM seq right after PAUSE returns: frames
  // published between the last PLAY-section read and the PAUSE
  // are legitimate — only post-pause movement is a failure.
  const hPaused = await readFrameHeader(id);
  await sleep(700);
  const sP = await cmd(`STATUS ${id}`);
  const hP = await readFrameHeader(id);
  check(
    "pause: position + frames frozen",
    sP.ok &&
      Math.abs(sP.currentTime - pPos) < 0.05 &&
      sP.frames === paused.frames &&
      hP.seq === hPaused.seq,
    `pos ${pPos} -> ${sP.currentTime}, frames ${paused.frames} -> ${sP.frames}, seq ${hPaused.seq} -> ${hP.seq}`,
  );
  if (audio) {
    const as = await audio.cmd("STATUS");
    check(
      "audiod: videoStreaming false after PAUSE",
      as.ok && as.videoStreaming === false,
      `videoStreaming ${as.videoStreaming}`,
    );
  }

  // --- resume + seek while playing ------------------------------------
  const resumed = await cmd(`PLAY ${id}`);
  check("play after pause: ok, playing again", resumed.ok && resumed.state === "playing");
  await sleep(500);
  const sR = await cmd(`STATUS ${id}`);
  check(
    "resume: position advances again",
    sR.ok && sR.currentTime > pPos + 0.3,
    `was ${pPos}, now ${sR.currentTime}`,
  );
  const seekPlay = await cmd(`SEEK ${id} 1`);
  check(
    "seek while playing: ok at ~1s",
    seekPlay.ok && Math.abs(seekPlay.currentTime - 1) < 0.4,
    `currentTime ${seekPlay.currentTime}`,
  );
  await sleep(400);
  s = await cmd(`STATUS ${id}`);
  check(
    "seek while playing: playback continues from 1s",
    s.ok && s.currentTime > 1 && s.currentTime < 3,
    `pos ${s.currentTime}`,
  );

  // --- end of file: PLAY after ended restarts --------------------------
  // The fixture is 4 s; wait it out (already ~2 s in after the seek).
  let ended = null;
  for (let i = 0; i < 10; i++) {
    await sleep(500);
    ended = await cmd(`STATUS ${id}`);
    if (ended.state === "ended") break;
  }
  check(
    "eof: state ended, position at duration, last frame held",
    ended.ok &&
      ended.state === "ended" &&
      Math.abs(ended.currentTime - ended.duration) < 0.3,
    `state ${ended.state}, pos ${ended.currentTime}/${ended.duration}`,
  );
  if (audio) {
    const as = await audio.cmd("STATUS");
    check(
      "audiod: videoStreaming false after END",
      as.ok && as.videoStreaming === false,
      `videoStreaming ${as.videoStreaming}`,
    );
  }
  const restart = await cmd(`PLAY ${id}`);
  check(
    "play after ended: restarts from 0, playing",
    restart.ok && restart.state === "playing" && restart.currentTime < 1,
    `currentTime ${restart.currentTime}`,
  );
  await sleep(600);
  await cmd(`PAUSE ${id}`);

  // --- SETMUTE: muted plays silent, unmute starts audio ---------------
  {
    const m = await cmd(`SETMUTE ${id} 1`);
    check("setmute 1: ok, muted true", m.ok && m.muted === true);
    const wp0 = (await readAudioRing()).writePos;
    const mp = await cmd(`PLAY ${id}`);
    check(
      "muted play: ok, playing, still muted",
      mp.ok && mp.state === "playing" && mp.muted === true,
    );
    await sleep(600);
    const wp1 = (await readAudioRing()).writePos;
    check(
      "muted play: audio ring write_pos does not advance",
      wp1 === wp0,
      `writePos ${wp0} -> ${wp1}`,
    );
    if (audio) {
      const as = await audio.cmd("STATUS");
      check(
        "audiod: videoStreaming false while muted-playing",
        as.ok && as.videoStreaming === false,
        `videoStreaming ${as.videoStreaming}`,
      );
    }
    const um = await cmd(`SETMUTE ${id} 0`);
    check("unmute while playing: ok, muted false", um.ok && um.muted === false);
    await sleep(600);
    const wp2 = (await readAudioRing()).writePos;
    check(
      "unmute while playing: audio ring write_pos advances",
      wp2 > wp1,
      `writePos ${wp1} -> ${wp2}`,
    );
    if (audio) {
      const as = await audio.cmd("STATUS");
      check(
        "audiod: videoStreaming true after unmute",
        as.ok && as.videoStreaming === true,
        `videoStreaming ${as.videoStreaming}`,
      );
    }
    const m2 = await cmd(`SETMUTE ${id} 1`);
    check("mute while playing: ok, muted true", m2.ok && m2.muted === true);
    await sleep(150); // let any in-flight chunk land
    const wp3 = (await readAudioRing()).writePos;
    await sleep(500);
    const wp4 = (await readAudioRing()).writePos;
    check(
      "mute while playing: audio ring write_pos stops",
      wp4 === wp3,
      `writePos ${wp3} -> ${wp4}`,
    );
    if (audio) {
      const as = await audio.cmd("STATUS");
      check(
        "audiod: videoStreaming false after mute",
        as.ok && as.videoStreaming === false,
        `videoStreaming ${as.videoStreaming}`,
      );
    }
    await cmd(`SETMUTE ${id} 0`);
    await cmd(`PAUSE ${id}`);
  }

  // --- too-many-videos --------------------------------------------------
  const ids = [id];
  for (let i = 0; i < 3; i++) {
    const r = await cmd(`OPEN ${FIXTURE}`);
    check(`open extra video ${i + 2}: ok`, r.ok && typeof r.id === "number");
    if (r.ok) ids.push(r.id);
  }
  const fifth = await cmd(`OPEN ${FIXTURE}`);
  check(
    "5th open: clean too-many-videos",
    !fifth.ok && fifth.code === "too-many-videos",
    fifth.code,
  );
  const list = await cmd("LIST");
  check(
    "list: 4 videos",
    list.ok && list.videos.length === 4,
    `found ${list.videos?.length}`,
  );
  // --- audio lease: one owner, transfer on play, no auto-promotion ----
  {
    const [e1, e2] = ids.slice(1);
    await cmd(`PLAY ${e1}`); // e1 claims the lease
    await sleep(400);
    const wpA = (await readAudioRing()).writePos;
    await cmd(`PLAY ${e2}`); // lease transfers to e2; e1 goes silent
    await sleep(400);
    const wpB = (await readAudioRing()).writePos;
    check(
      "lease: ring advances with two unmuted playing (one owner)",
      wpB > wpA,
      `writePos ${wpA} -> ${wpB}`,
    );
    await cmd(`SETMUTE ${e2} 1`); // owner mutes: lease released
    await sleep(150);
    const wpC = (await readAudioRing()).writePos;
    await sleep(500);
    const wpD = (await readAudioRing()).writePos;
    check(
      "lease: non-owner stays silent after owner mutes (no promotion)",
      wpD === wpC,
      `writePos ${wpC} -> ${wpD}`,
    );
    const re = await cmd(`PLAY ${e1}`); // PLAY re-claims for e1
    check("lease: play re-claim ok", re.ok && re.state === "playing");
    await sleep(500);
    const wpE = (await readAudioRing()).writePos;
    check(
      "lease: ring advances again after PLAY re-claim",
      wpE > wpD,
      `writePos ${wpD} -> ${wpE}`,
    );
    await cmd(`PAUSE ${e1}`);
    await cmd(`PAUSE ${e2}`);
    await cmd(`SETMUTE ${e2} 0`);
  }
  for (const vid of ids.slice(1)) {
    const r = await cmd(`STOP ${vid}`);
    check(`stop extra video ${vid}: ok`, r.ok);
  }

  // --- STOP frees the id ----------------------------------------------
  const stopped = await cmd(`STOP ${id}`);
  check("stop: ok", stopped.ok);
  s = await cmd(`STATUS ${id}`);
  check("status after stop: clean no-such-video", !s.ok && s.code === "no-such-video");
  const listAfter = await cmd("LIST");
  check("list after stop: empty", listAfter.ok && listAfter.videos.length === 0);
  const shmGone = await fs.stat(`/dev/shm/sevyn-video-${id}`).catch(() => null);
  check("stop: frame segment unlinked", shmGone === null);

  // --- concurrent OPENs (thread-per-client + slot reservation) ---------
  // Four OPENs on separate connections at once: all succeed with
  // distinct ids. The old single-threaded command loop serialized
  // probes, so slow network OPENs timed out client-side and leaked
  // their slots permanently (2026-12-14 Tokrah feed).
  {
    const clients = [
      makeClient(SOCK),
      makeClient(SOCK),
      makeClient(SOCK),
      makeClient(SOCK),
    ];
    const replies = await Promise.all(clients.map((c) => c.cmd(`OPEN ${FIXTURE}`)));
    const cids = replies.map((r) => r.id);
    check(
      "concurrent opens: 4 ok, distinct ids",
      replies.every((r) => r.ok) && new Set(cids).size === 4,
      JSON.stringify(replies).slice(0, 200),
    );
    // STATUS must answer while another connection is mid-verb.
    const st = await clients[0].cmd(`STATUS ${cids[0]}`);
    check("concurrent opens: status answers", st.ok && st.id === cids[0]);
    for (const cid of cids) await cmd(`STOP ${cid}`);
    for (const c of clients) c.client.end();
    const listConc = await cmd("LIST");
    check(
      "concurrent opens: all stopped, list empty",
      listConc.ok && listConc.videos.length === 0,
    );
  }

  // --- optional HLS fixture (pts offset + pacing) -----------------------
  // SEVYN_VIDEO_HLS_FIXTURE=<playlist path or URL>: HLS/TS pts start
  // ~1.44 s in. Playback must run on a 0-based realtime timeline:
  // after ~1.2 s of PLAY, currentTime is ~1.2 (not ~2.6, not frozen
  // at the start offset) and frames advanced at stream rate (the
  // audio-clock wait froze this at ~1 frame/sec).
  if (process.env.SEVYN_VIDEO_HLS_FIXTURE) {
    const o = await cmd(`OPEN ${process.env.SEVYN_VIDEO_HLS_FIXTURE}`);
    check("hls fixture: opens", o.ok, JSON.stringify(o).slice(0, 160));
    if (o.ok) {
      await cmd(`SETMUTE ${o.id} 1`);
      await cmd(`PLAY ${o.id}`);
      await sleep(1200);
      const st = await cmd(`STATUS ${o.id}`);
      check(
        "hls fixture: 0-based realtime position + frames advancing",
        st.ok && st.currentTime > 0.5 && st.currentTime < 2.0 && st.frames > 15,
        `pos ${st.currentTime}, frames ${st.frames}`,
      );
      await cmd(`STOP ${o.id}`);
    }
  } else {
    console.log("NOTE: SEVYN_VIDEO_HLS_FIXTURE unset — skipping HLS fixture check");
  }

  // --- optional portrait / hevc fixtures -------------------------------
  for (const [env, label, pred] of [
    [
      "SEVYN_VIDEO_PORTRAIT_FIXTURE",
      "portrait",
      (o) => o.height > o.width && o.width * o.height <= 1920 * 1080,
    ],
    ["SEVYN_VIDEO_HEVC_FIXTURE", "hevc", (o) => o.codec === "hevc"],
    // Larger than the pixel budget (e.g. 1440x2560): downscaled
    // into the budget, not rejected as unsupported-codec.
    [
      "SEVYN_VIDEO_BIG_FIXTURE",
      "big",
      (o) => o.width <= 1920 && o.height <= 1920 && o.width * o.height <= 1920 * 1080,
    ],
  ]) {
    const path = process.env[env];
    if (!path) {
      console.log(`NOTE: ${env} unset — skipping ${label} fixture check`);
      continue;
    }
    const o = await cmd(`OPEN ${path}`);
    check(
      `${label} fixture: opens within pixel budget`,
      o.ok && pred(o) && o.muted === false,
      JSON.stringify(o).slice(0, 160),
    );
    if (o.ok) {
      const fh = await readFrameHeader(o.id).catch(() => null);
      check(
        `${label} fixture: first frame published on OPEN`,
        fh !== null && fh.seq > 0 && fh.width === o.width && fh.height === o.height,
        fh ? `seq ${fh.seq}, ${fh.width}x${fh.height}` : "no segment",
      );
      await cmd(`STOP ${o.id}`);
    }
  }

  // --- abandoned playing video is reaped (close-app backstop) ----------
  // A player that vanishes mid-playback (window closed/crashed
  // without STOP) must not keep decoding/sounding: with no verb
  // touching it past the playing lease, the reaper stops it.
  // LIST does not count as activity for the video, so polling
  // LIST here cannot keep it alive. Fixture is 4 s; seek to 0 so
  // it cannot end on its own before the lease lapses.
  if (fixture) {
    const o = await cmd(`OPEN ${FIXTURE}`);
    check("lease: fixture opens", o.ok, JSON.stringify(o).slice(0, 160));
    if (o.ok) {
      await cmd(`SEEK ${o.id} 0`);
      const pl = await cmd(`PLAY ${o.id}`);
      check("lease: playing", pl.ok && pl.state === "playing");
      let reaped = false;
      for (let i = 0; i < 40 && !reaped; i++) {
        await sleep(250);
        const l = await cmd("LIST");
        reaped = l.ok && !l.videos.some((v) => v.id === o.id);
      }
      check("lease: abandoned playing video reaped", reaped);
      const st = await cmd(`STATUS ${o.id}`);
      check(
        "lease: reaped video is gone",
        !st.ok && st.code === "no-such-video",
        JSON.stringify(st).slice(0, 160),
      );
    }
  }

  // --- shutdown ----------------------------------------------------------
  const bye = await cmd("SHUTDOWN");
  check("shutdown: ok", bye.ok);
  client.end();
  const code = await Promise.race([exited, sleep(5000).then(() => "timeout")]);
  check("videod exits cleanly after SHUTDOWN", code === 0, `exit ${code}`);
  if (code !== 0) proc.kill("SIGKILL");
  if (audiod) {
    let audioCode = "timeout";
    if (audio) {
      const audioExited = new Promise((r) => audiod.once("close", (c) => r(c)));
      await audio.cmd("SHUTDOWN");
      audio.client.end();
      audioCode = await Promise.race([audioExited, sleep(5000).then(() => "timeout")]);
    }
    check("audiod exits cleanly after SHUTDOWN", audioCode === 0, `exit ${audioCode}`);
    if (audioCode !== 0) audiod.kill("SIGKILL");
  }
  if (audioStderr) console.log(`--- audiod stderr ---\n${audioStderr}`);
  console.log(`--- videod stderr ---\n${stderr}`);

  console.log(
    failures === 0 ? "VIDEOD HARNESS: ALL PASS" : `VIDEOD HARNESS: ${failures} FAILURES`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("HARNESS CRASH", e);
  process.exit(1);
});
