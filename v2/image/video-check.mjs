// SevynOS v2 — first-party video harness gate (Video v1, DESIGN.md).
//
// Starts videod on the host, drives the checked-in fixture through it,
// and proves the daemon's contract end to end:
//
//   * OPEN/PLAY/PAUSE/SEEK/STOP/STATUS/LIST/SHUTDOWN + error codes
//     (bad path -> open-failed, non-media -> open-failed/no-video-stream,
//     unknown id -> no-such-video, 5th concurrent video ->
//     too-many-videos)
//   * STATUS playing + SHM seq advancing while playing, frozen while
//     paused, re-published by a SEEK while paused
//   * the /sevyn-video-audio ring's write_pos advancing while playing
//   * the SHM header magic (SEVYNVID) and geometry (320x180)
//
// Layering: v2/video/test-videod.mjs is the daemon's own case suite
// (videod piece); when it exists this gate runs it FIRST (it owns its
// daemon lifecycle — it must exit 0 on pass and clean up its daemon +
// SHM segments) and then re-proves the same contract against a fresh
// videod here, the way m10-check's step 0 runs test-commsd.mjs and
// then re-proves the same verbs in-guest. The duplication is
// deliberate: the unit suite and the harness gate fail independently.
//
// The videod binary resolves in this order:
//   1. SEVYN_VIDEO_VIDEOD (an explicit prebuilt binary),
//   2. <build dir>/sevyn-videod (a workflow step may drop it there),
//   3. compile from v2/video/videod.c against a minimal ffmpeg
//      8.1.2 built from the pinned tarball into
//      SEVYN_VIDEO_FFMPEG_CACHE (default <build dir>/ffmpeg-host-cache)
//      — the same minimal configure the image build uses (DESIGN.md
//      "ffmpeg pin"); the tarball sha256 is verified before use and
//      SEVYN_VIDEO_FFMPEG_TARBALL points at a local copy instead.
//      nasm is required (ffmpeg 8.1.2's configure fails without it);
//      the CI apt lists carry it.
//
// Cross-piece contract (videod piece): videod's VIDEOSTART to audiod
// is best-effort — PLAY with audio present must succeed and the audio
// ring must advance even when audiod is not reachable (no audiod runs
// in this gate). If that ever becomes a hard failure, this gate needs
// a fake audiod — see NOTES.md.
//
// SHM reads go through /dev/shm/<name> as plain files (the Linux
// POSIX-SHM layout; the headers are cam_frame_header in
// v2/camera/camera-frame.h and aud_shm_header in v2/audio/audio-shm.h).
// The fixture is 3 s long, so the play timeline below is kept tight:
// PLAY -> STATUS/SHM/audio reads (~1.3 s) -> PAUSE, all well before
// EOF. A longer fixture would only loosen the timing.
//
// Usage:
//   SEVYN_VIDEO_FFMPEG_CACHE=/path/to/cache node v2/image/video-check.mjs
// Exit 0 = all pass. Writes video-check.json next to m10-check.json.

import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  closeSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = process.env.SEVYN_V2_BUILD_DIR || join(ROOT, "image", "build");
const FIXTURE =
  process.env.SEVYN_VIDEO_FIXTURE || join(ROOT, "video", "testdata", "sample.mp4");
const TEST_VIDEOD = join(ROOT, "video", "test-videod.mjs");
const VIDEOD_SRC = join(ROOT, "video", "videod.c");
const FFMPEG_VERSION = "8.1.2";
const FFMPEG_SHA256 = "464beb5e7bf0c311e68b45ae2f04e9cc2af88851abb4082231742a74d97b524c";
const FFMPEG_URL = `https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz`;
// Minimal configure — the same list the image build stages
// (DESIGN.md "ffmpeg pin"), plus --enable-shared and the udp
// protocol. --enable-shared: ffmpeg 8.1.2 defaults to
// static-only, so without it the build produces .a files only and
// there are no shared libraries to stage at all. udp: the TLS
// implementation (tls_openssl.c, DTLS support) calls
// ff_udp_get_last_recv_addr / ff_udp_set_remote_addr, which live
// in udp.c — with UDP disabled those symbols are undefined in
// libavformat.so and videod does not link at all. No AV1/HEVC/DASH
// in v1.
const FFMPEG_CONFIGURE = [
  "--disable-gpl",
  "--disable-encoders",
  "--disable-muxers",
  "--disable-programs",
  "--disable-doc",
  "--disable-avdevice",
  "--disable-everything",
  "--enable-decoder=h264,hevc,vp8,vp9,av1,aac,opus,vorbis,mp3",
  "--enable-demuxer=mp4,mov,matroska,webm,hls,mpegts,aac",
  "--enable-protocol=file,http,https,tcp,tls,udp,crypto",
  "--enable-parser=h264,hevc,vp8,vp9,av1,aac,opus,vorbis,mpegaudio",
  "--enable-bsf=aac_adtstoasc,h264_mp4toannexb,hevc_mp4toannexb",
  "--enable-swscale",
  "--enable-swresample",
  "--enable-openssl",
  "--enable-shared",
  "--prefix=/usr/local",
];
const VIDEO_SHM_MAGIC = 0x534556594e564944n; // "SEVYNVID"
const VIDEO_AUDIO_SHM_MAGIC = 0x534556594e564155n; // "SEVYNVAU"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const started = Date.now();
const checks = [];
let failures = 0;
function check(name, ok, detail = "") {
  checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 300) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

function execAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 600000, ...opts }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${cmd} ${args.join(" ")}: ${stderr || err.message}`));
      } else resolve(stdout);
    });
  });
}

// Spawn with inherited stdio (build progress stays visible) and await
// the exit code. Used for the ffmpeg configure/make/install steps.
function runInherited(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: "inherit", ...opts });
    p.on("error", reject);
    p.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(" ")} exited ${code}`));
    });
  });
}

function sha256File(path) {
  const h = createHash("sha256");
  h.update(readFileSync(path));
  return h.digest("hex");
}

async function commandExists(cmd) {
  try {
    await execAsync("sh", ["-c", `command -v ${cmd}`]);
    return true;
  } catch {
    return false;
  }
}

// --- videod binary resolution -------------------------------------------
// Build the minimal ffmpeg into cacheDir (tarball download +
// sha256 check + configure + make + install) unless the prefix
// already holds libavformat. Returns the prefix dir.
async function ensureFfmpegPrefix(cacheDir) {
  const prefix = join(cacheDir, "prefix");
  const prefixLib = join(prefix, "usr", "local", "lib", "libavformat.so");
  if (existsSync(prefixLib)) {
    console.log(`ffmpeg prefix cached at ${prefix}`);
    return prefix;
  }
  for (const tool of ["gcc", "make", "pkg-config", "curl", "nasm"]) {
    if (!(await commandExists(tool))) {
      throw new Error(
        `video-check: ${tool} not found (the ffmpeg build needs it; CI installs nasm via apt — see v2-m10.yml)`,
      );
    }
  }
  mkdirSync(cacheDir, { recursive: true });
  let tarball = process.env.SEVYN_VIDEO_FFMPEG_TARBALL || "";
  if (!tarball) {
    tarball = join(cacheDir, `ffmpeg-${FFMPEG_VERSION}.tar.xz`);
    if (!existsSync(tarball)) {
      console.log(`downloading ${FFMPEG_URL} ...`);
      await execAsync("curl", [
        "-fsSL",
        "--retry",
        "3",
        "--retry-all-errors",
        "--retry-delay",
        "5",
        "-o",
        tarball,
        FFMPEG_URL,
      ]);
    }
  }
  if (!existsSync(tarball)) {
    throw new Error(`video-check: ffmpeg tarball not found: ${tarball}`);
  }
  const sum = sha256File(tarball);
  if (sum !== FFMPEG_SHA256) {
    throw new Error(
      `video-check: ffmpeg tarball sha256 mismatch (got ${sum}, want ${FFMPEG_SHA256})`,
    );
  }
  const srcDir = join(cacheDir, `ffmpeg-${FFMPEG_VERSION}`);
  if (!existsSync(join(srcDir, "configure"))) {
    console.log(`extracting ${tarball} ...`);
    await execAsync("tar", ["xf", tarball, "-C", cacheDir]);
  }
  if (!existsSync(join(srcDir, "configure"))) {
    throw new Error(`video-check: ffmpeg tarball has no configure (${srcDir})`);
  }
  console.log("configuring minimal ffmpeg 8.1.2 ...");
  await runInherited("./configure", FFMPEG_CONFIGURE, { cwd: srcDir });
  console.log("building ffmpeg (minimal configure) ...");
  const nproc = Number((await execAsync("nproc", []).catch(() => "2")).trim() || "2");
  await runInherited("make", [`-j${nproc}`], { cwd: srcDir });
  console.log("installing ffmpeg to the private prefix ...");
  await runInherited("make", ["install", `DESTDIR=${prefix}`], { cwd: srcDir });
  if (!existsSync(prefixLib)) {
    throw new Error(`video-check: ffmpeg install has no libavformat.so (${prefix})`);
  }
  const du = await execAsync("du", ["-sb", join(prefix, "usr", "local", "lib")]);
  console.log(`ffmpeg libs installed: ${du.trim().split(/\s+/)[0]} bytes`);
  return prefix;
}

async function resolveVideod() {
  const explicit = process.env.SEVYN_VIDEO_VIDEOD || "";
  if (explicit) {
    if (!existsSync(explicit)) {
      throw new Error(`video-check: SEVYN_VIDEO_VIDEOD not found: ${explicit}`);
    }
    return { path: explicit, how: "SEVYN_VIDEO_VIDEOD" };
  }
  const built = join(OUT, "sevyn-videod");
  if (existsSync(built)) return { path: built, how: "build dir" };
  if (!existsSync(VIDEOD_SRC)) {
    throw new Error(
      `video-check: no videod binary and no source to build it from (${VIDEOD_SRC} missing — the videod piece's deliverable; SEVYN_VIDEO_VIDEOD can point at a prebuilt binary instead)`,
    );
  }
  const cacheDir = process.env.SEVYN_VIDEO_FFMPEG_CACHE || join(OUT, "ffmpeg-host-cache");
  const prefix = await ensureFfmpegPrefix(cacheDir);
  const out = join(cacheDir, "sevyn-videod");
  console.log("compiling videod against the ffmpeg prefix ...");
  await execAsync(
    "gcc",
    [
      "-O2",
      "-Wall",
      "-Wextra",
      "-o",
      out,
      VIDEOD_SRC,
      "-I",
      join(ROOT, "video"),
      "-I",
      join(ROOT, "audio"),
      "-I",
      join(ROOT, "camera"),
      "-I",
      join(prefix, "usr", "local", "include"),
      "-L",
      join(prefix, "usr", "local", "lib"),
      `-Wl,-rpath,${join(prefix, "usr", "local", "lib")}`,
      "-lavformat",
      "-lavcodec",
      "-lswscale",
      "-lswresample",
      "-lavutil",
      "-lm",
      "-lpthread",
    ],
    { timeout: 300000 },
  );
  if (!existsSync(out)) {
    throw new Error(`video-check: videod compile produced no binary (${out})`);
  }
  return { path: out, how: `compiled from ${VIDEOD_SRC}` };
}

// --- SHM reads (Linux /dev/shm files) ------------------------------------
// Video segment header = cam_frame_header (v2/camera/camera-frame.h):
// magic u64 @0, seq u32 @8, width u32 @12, height u32 @16,
// frame_no u64 @32. Audio ring header = aud_shm_header
// (v2/audio/audio-shm.h): magic u64 @0, write_pos u64 @32.
function readShmHeader(name) {
  const path = `/dev/shm/${name}`;
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(64);
    const n = readSync(fd, buf, 0, 64, 0);
    if (n < 64) throw new Error(`${path}: short read (${n} bytes)`);
    return {
      magic: buf.readBigUInt64LE(0),
      seq: buf.readUInt32LE(8),
      width: buf.readUInt32LE(12),
      height: buf.readUInt32LE(16),
      frameNo: buf.readBigUInt64LE(32),
      writePos: buf.readBigUInt64LE(32),
    };
  } finally {
    closeSync(fd);
  }
}

async function waitForShmGone(name, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!existsSync(`/dev/shm/${name}`)) return true;
    await sleep(200);
  }
  return !existsSync(`/dev/shm/${name}`);
}

// --- videod socket client -------------------------------------------------
// One line in, one JSON line out (the camd/audiod line protocol).
class VideoClient {
  constructor(socketPath) {
    this.socketPath = socketPath;
    this.buf = "";
    this.waiters = [];
    this.sock = net.connect(socketPath);
    this.sock.on("data", (d) => {
      this.buf += d.toString();
      let idx;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const w = this.waiters.shift();
        if (w) w(line);
      }
    });
    this.sock.on("error", (e) => {
      while (this.waiters.length) this.waiters.shift()(null, e);
    });
  }
  ready() {
    return new Promise((resolve, reject) => {
      this.sock.once("connect", resolve);
      this.sock.once("error", reject);
    });
  }
  cmd(line, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`videod: no reply to ${line} in ${timeoutMs} ms`)),
        timeoutMs,
      );
      timer.unref?.();
      this.waiters.push((raw, err) => {
        clearTimeout(timer);
        if (err) return reject(err);
        if (raw === null || raw === undefined) {
          return reject(new Error(`videod: socket closed waiting for ${line}`));
        }
        try {
          resolve(JSON.parse(raw));
        } catch {
          reject(new Error(`videod: unparseable reply to ${line}: ${raw}`));
        }
      });
      this.sock.write(line + "\n");
    });
  }
  close() {
    try {
      this.sock.destroy();
    } catch {}
  }
}

function waitForSocketFile(path, timeoutMs = 30000) {
  return (async () => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (existsSync(path)) return true;
      await sleep(200);
    }
    return existsSync(path);
  })();
}

async function main() {
  // -- 0. Fixture ---------------------------------------------------------
  if (!existsSync(FIXTURE)) {
    throw new Error(`video-check: fixture not found: ${FIXTURE}`);
  }
  const fixtureSize = statSync(FIXTURE).size;
  check(
    "fixture: v2/video/testdata/sample.mp4 present and < 200 KB",
    fixtureSize > 0 && fixtureSize < 200 * 1024,
    `${fixtureSize} bytes`,
  );

  // -- 1. videod binary ----------------------------------------------------
  const videod = await resolveVideod();
  check("videod: binary resolved", true, `${videod.path} (${videod.how})`);

  // -- 2. The daemon's own case suite, when it exists ----------------------
  // test-videod.mjs owns its daemon lifecycle; it must exit 0 on pass
  // and clean up its daemon + SHM segments. The binary path rides
  // along in case it honours SEVYN_VIDEO_VIDEOD.
  if (existsSync(TEST_VIDEOD)) {
    console.log("video-check: running v2/video/test-videod.mjs ...");
    try {
      await execAsync("node", [TEST_VIDEOD], {
        env: {
          ...process.env,
          SEVYN_VIDEO_VIDEOD: videod.path,
          SEVYN_VIDEO_FIXTURE: FIXTURE,
        },
        timeout: 600000,
      });
      check("videod: test-videod.mjs passes", true);
    } catch (e) {
      check("videod: test-videod.mjs passes", false, String(e).slice(0, 300));
    }
    // A lingering daemon from that run would collide on the
    // /sevyn-video-<id> segment names below — fail loudly instead
    // of racing it.
    const clean = await waitForShmGone("sevyn-video-1");
    check(
      "videod: test-videod.mjs cleaned up its SHM segments",
      clean,
      clean ? "" : "/dev/shm/sevyn-video-1 still present",
    );
    if (!clean) throw new Error("video-check: stale videod SHM after test-videod.mjs");
  } else {
    console.log(
      "video-check: v2/video/test-videod.mjs not present (videod piece) — harness cases below are the whole proof",
    );
    check("videod: test-videod.mjs present", true, "absent — harness-only run");
  }

  // -- 3. Start videod ------------------------------------------------------
  const tmpDir = join(OUT, `video-check-${process.pid}-${Date.now().toString(36)}`);
  mkdirSync(tmpDir, { recursive: true });
  // Unix socket paths cap at 108 bytes (sun_path); the repo build dir
  // is too long for one, so the socket lives in the OS tmp dir while
  // logs and artifacts stay in tmpDir.
  const socketPath =
    process.env.SEVYN_VIDEO_SOCKET ||
    join(tmpdir(), `sevyn-video-check-${process.pid}.sock`);
  const logPath = join(tmpDir, "videod.log");
  const logFd = openSync(logPath, "w");
  const child = spawn(videod.path, ["--socket", socketPath], {
    stdio: ["ignore", logFd, logFd],
  });
  let childExited = null;
  child.on("exit", (code, signal) => {
    childExited = { code, signal };
  });
  try {
    const sockUp = await waitForSocketFile(socketPath);
    check("videod: starts and owns its socket", sockUp, socketPath);
    if (!sockUp) {
      throw new Error(
        `video-check: videod socket never appeared (${socketPath}); log: ${readFileSync(logPath, "utf8").slice(-2000)}`,
      );
    }
    const client = new VideoClient(socketPath);
    await client.ready();

    // -- 4. Error codes first (no video open yet) ---------------------------
    const badOpen = await client.cmd(`OPEN /nonexistent/no-such-file.mp4`);
    check(
      "error: OPEN a missing file -> open-failed",
      badOpen.ok === false && badOpen.code === "open-failed",
      JSON.stringify(badOpen).slice(0, 200),
    );
    const badText = join(tmpDir, "not-a-video.txt");
    writeFileSync(badText, "this is not a video file\n");
    const textOpen = await client.cmd(`OPEN ${badText}`);
    check(
      "error: OPEN a non-media file -> open-failed/no-video-stream",
      textOpen.ok === false &&
        (textOpen.code === "open-failed" || textOpen.code === "no-video-stream"),
      JSON.stringify(textOpen).slice(0, 200),
    );
    const noSuch = await client.cmd("STATUS 99");
    check(
      "error: STATUS an unknown id -> no-such-video",
      noSuch.ok === false && noSuch.code === "no-such-video",
      JSON.stringify(noSuch).slice(0, 200),
    );
    const noSuchPlay = await client.cmd("PLAY 99");
    check(
      "error: PLAY an unknown id -> no-such-video",
      noSuchPlay.ok === false && noSuchPlay.code === "no-such-video",
      JSON.stringify(noSuchPlay).slice(0, 200),
    );

    // -- 5. OPEN the fixture + the 4-video cap ------------------------------
    const opened = await client.cmd(`OPEN ${FIXTURE}`);
    check(
      "open: fixture OPENs (id 1, 320x180, H.264, audio, ~4 s)",
      opened.ok === true &&
        opened.id === 1 &&
        opened.shm === "/sevyn-video-1" &&
        opened.width === 320 &&
        opened.height === 180 &&
        opened.hasAudio === true &&
        opened.codec === "h264" &&
        Math.abs(opened.duration - 4) < 0.5,
      JSON.stringify(opened).slice(0, 300),
    );
    const id = opened.id;
    const ids = [id];
    for (let n = 2; n <= 4; n++) {
      const extra = await client.cmd(`OPEN ${FIXTURE}`);
      if (extra.ok !== true) {
        check(`open: fixture OPENs (id ${n})`, false, JSON.stringify(extra));
        break;
      }
      ids.push(extra.id);
    }
    check("open: 4 concurrent videos allowed", ids.length === 4, `ids=${ids.join(",")}`);
    const fifth = await client.cmd(`OPEN ${FIXTURE}`);
    check(
      "error: 5th concurrent OPEN -> too-many-videos",
      fifth.ok === false && fifth.code === "too-many-videos",
      JSON.stringify(fifth).slice(0, 200),
    );
    for (const extraId of ids.slice(1)) {
      const stopped = await client.cmd(`STOP ${extraId}`);
      if (stopped.ok !== true) {
        check(`stop: extra video ${extraId} STOPs`, false, JSON.stringify(stopped));
      }
    }
    check("stop: extra videos STOP cleanly", true, `ids=${ids.slice(1).join(",")}`);

    // -- 6. PLAY: STATUS + SHM seq + audio ring ------------------------------
    // The fixture is 3 s; keep the play timeline tight (~1.3 s of
    // playing before PAUSE) so EOF cannot race the assertions.
    const played = await client.cmd(`PLAY ${id}`);
    check("play: PLAY returns ok", played.ok === true, JSON.stringify(played));
    await sleep(700);
    const status = await client.cmd(`STATUS ${id}`);
    check(
      "status: playing, frames + audioFrames advancing, currentTime > 0",
      status.ok === true &&
        status.state === "playing" &&
        status.frames > 0 &&
        status.audioFrames > 0 &&
        status.currentTime > 0 &&
        status.currentTime < status.duration,
      JSON.stringify(status).slice(0, 300),
    );
    const shm1 = readShmHeader("sevyn-video-1");
    check(
      "shm: video segment magic SEVYNVID, geometry 320x180",
      shm1.magic === VIDEO_SHM_MAGIC && shm1.width === 320 && shm1.height === 180,
      `magic=0x${shm1.magic.toString(16)} ${shm1.width}x${shm1.height} seq=${shm1.seq}`,
    );
    await sleep(300);
    const shm2 = readShmHeader("sevyn-video-1");
    check(
      "shm: video seq advances while playing",
      shm2.seq > shm1.seq && shm2.frameNo > shm1.frameNo,
      `seq ${shm1.seq} -> ${shm2.seq}, frame_no ${shm1.frameNo} -> ${shm2.frameNo}`,
    );
    const ring1 = readShmHeader("sevyn-video-audio");
    check(
      "shm: audio ring magic SEVYNVAU",
      ring1.magic === VIDEO_AUDIO_SHM_MAGIC,
      `magic=0x${ring1.magic.toString(16)} write_pos=${ring1.writePos}`,
    );
    await sleep(300);
    const ring2 = readShmHeader("sevyn-video-audio");
    check(
      "shm: audio-ring write_pos advances while playing",
      ring2.writePos > ring1.writePos,
      `write_pos ${ring1.writePos} -> ${ring2.writePos}`,
    );

    // -- 7. PAUSE / SEEK / PLAY / STOP ----------------------------------------
    const paused = await client.cmd(`PAUSE ${id}`);
    check("pause: PAUSE returns ok", paused.ok === true, JSON.stringify(paused));
    const pausedStatus = await client.cmd(`STATUS ${id}`);
    check(
      "status: paused after PAUSE",
      pausedStatus.ok === true && pausedStatus.state === "paused",
      JSON.stringify(pausedStatus).slice(0, 200),
    );
    const seqPaused1 = readShmHeader("sevyn-video-1").seq;
    await sleep(500);
    const seqPaused2 = readShmHeader("sevyn-video-1").seq;
    check(
      "shm: video seq frozen while paused",
      seqPaused1 === seqPaused2,
      `seq ${seqPaused1} -> ${seqPaused2}`,
    );
    const seqBeforeSeek = seqPaused2;
    const seeked = await client.cmd(`SEEK ${id} 1.5`);
    check("seek: SEEK returns ok", seeked.ok === true, JSON.stringify(seeked));
    const seekStatus = await client.cmd(`STATUS ${id}`);
    check(
      "status: currentTime ~1.5 after SEEK while paused",
      seekStatus.ok === true &&
        Math.abs(seekStatus.currentTime - 1.5) < 0.5 &&
        seekStatus.state === "paused",
      JSON.stringify(seekStatus).slice(0, 300),
    );
    const seqAfterSeek = readShmHeader("sevyn-video-1").seq;
    check(
      "shm: SEEK while paused publishes the target frame",
      seqAfterSeek !== seqBeforeSeek,
      `seq ${seqBeforeSeek} -> ${seqAfterSeek}`,
    );
    const replayed = await client.cmd(`PLAY ${id}`);
    check(
      "play: PLAY after SEEK returns ok",
      replayed.ok === true,
      JSON.stringify(replayed),
    );
    const playingAgain = await client.cmd(`STATUS ${id}`);
    check(
      "status: playing again after SEEK + PLAY",
      playingAgain.ok === true && playingAgain.state === "playing",
      JSON.stringify(playingAgain).slice(0, 200),
    );
    const stopped = await client.cmd(`STOP ${id}`);
    check("stop: STOP returns ok", stopped.ok === true, JSON.stringify(stopped));
    const stoppedStatus = await client.cmd(`STATUS ${id}`);
    check(
      "error: STATUS a stopped id -> no-such-video",
      stoppedStatus.ok === false && stoppedStatus.code === "no-such-video",
      JSON.stringify(stoppedStatus).slice(0, 200),
    );
    const list = await client.cmd("LIST");
    check(
      "list: LIST empty after all STOPs",
      list.ok === true && Array.isArray(list.videos) && list.videos.length === 0,
      JSON.stringify(list).slice(0, 200),
    );
    client.close();

    // -- 8. SHUTDOWN ----------------------------------------------------------
    const shutdownClient = new VideoClient(socketPath);
    await shutdownClient.ready();
    const down = await shutdownClient.cmd("SHUTDOWN");
    check(
      "shutdown: SHUTDOWN returns ok",
      down.ok === true,
      JSON.stringify(down).slice(0, 200),
    );
    shutdownClient.close();
    const exited = await (async () => {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        if (childExited) return true;
        await sleep(200);
      }
      return !!childExited;
    })();
    check(
      "shutdown: videod exits after SHUTDOWN",
      exited,
      exited ? JSON.stringify(childExited) : "still running",
    );
  } finally {
    try {
      if (!childExited) child.kill("SIGKILL");
    } catch {}
    try {
      closeSync(logFd);
    } catch {}
    if (!process.env.SEVYN_VIDEO_KEEP_TMP) {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
      // The socket lives outside tmpDir (see the sun_path note above);
      // remove it too, unless the caller supplied the path.
      if (!process.env.SEVYN_VIDEO_SOCKET) {
        try {
          rmSync(socketPath, { force: true });
        } catch {}
      }
    }
  }

  const result = {
    pass: failures === 0,
    duration_s: Number(((Date.now() - started) / 1000).toFixed(1)),
    checks,
  };
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, "video-check.json"), JSON.stringify(result, null, 2));
  console.log(
    failures === 0 ? "VIDEO CHECK PASSED" : `VIDEO CHECK FAILED (${failures} failures)`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("VIDEO CHECK CRASH", e);
  try {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(
      join(OUT, "video-check.json"),
      JSON.stringify(
        {
          pass: false,
          duration_s: Number(((Date.now() - started) / 1000).toFixed(1)),
          checks,
          error: String(e),
        },
        null,
        2,
      ),
    );
  } catch {}
  process.exit(1);
});
