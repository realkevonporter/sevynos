// SevynOS v2 — camd host-side check.
//
// Compiles camd from source, starts it against the synthetic source
// (no camera hardware anywhere in CI), and proves the protocol:
// STATUS/LIST answer, preview frames flow and differ frame to
// frame, the MJPEG encoder ring carries decodable frames while the
// preview runs beside it (and stops on lease expiry), shutter
// writes a valid JPEG, DECODE round-trips that JPEG
// back to RGBA, a missing device answers available:false instead of
// faking a capture, and bad verbs fail cleanly. Also compiles the
// `sevyn` CLI and drives the same daemon through `sevyn camera`
// (socket + JSON + exit codes), the way the apps will.
//
// Usage: node v2/camera/camd-check.mjs
// Env: SEVYN_CAMD_CC (default gcc), SEVYN_CAMD_SKIP_CLI=1 to skip
// the sevyn.c compile (it is one big TU; the image build compiles
// it separately, so skipping here only loses the CLI half).
import { spawn, execFile } from "node:child_process";
import { createConnection } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CAMD_C = join(ROOT, "v2", "camera", "camd.c");
const SEVYN_C = join(ROOT, "v2", "update", "sevyn.c");
const CC = process.env.SEVYN_CAMD_CC || "gcc";

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { ...opts, timeout: 120_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.join(" ")}: ${stderr || err.message}`));
      else resolve({ stdout, stderr });
    });
  });
}

function jpegDims(buf) {
  // Minimal JPEG scan: SOI, then segments until a SOF0/1/2 gives dims.
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let off = 2;
  while (off + 9 < buf.length) {
    if (buf[off] !== 0xff) return null;
    const marker = buf[off + 1];
    if (marker === 0xda) return null; // SOS: no SOF before scan data
    const len = (buf[off + 2] << 8) | buf[off + 3];
    if (marker >= 0xc0 && marker <= 0xc2) {
      return {
        height: (buf[off + 5] << 8) | buf[off + 6],
        width: (buf[off + 7] << 8) | buf[off + 8],
      };
    }
    off += 2 + len;
  }
  return null;
}

function pngDims(buf) {
  // PNG magic + IHDR: width/height are big-endian at bytes 16/20.
  const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buf.length < 24 || !magic.every((b, i) => buf[i] === b)) return null;
  if (buf.toString("ascii", 12, 16) !== "IHDR") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

class CamdClient {
  constructor(sock) {
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    this.waiters = [];
    this.conn = createConnection(sock);
    this.conn.on("data", (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this.drain();
    });
    this.conn.on("error", () => {});
  }
  drain() {
    let idx;
    while ((idx = this.buf.indexOf(0x0a)) >= 0 && this.waiters.length > 0) {
      const line = this.buf.subarray(0, idx).toString("utf8");
      this.buf = this.buf.subarray(idx + 1);
      const w = this.waiters.shift();
      w(line);
    }
  }
  send(line) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timeout waiting for reply to ${line}`)),
        15_000,
      );
      this.waiters.push((reply) => {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(reply));
        } catch {
          reject(new Error(`non-JSON reply to ${line}: ${reply}`));
        }
      });
      this.conn.write(`${line}\n`);
    });
  }
  close() {
    this.conn.destroy();
  }
}

const tmp = mkdtempSync(join(tmpdir(), "camd-check-"));
const camdBin = join(tmp, "sevyn-camd");
const dataDir = join(tmp, "data");
mkdirSync(dataDir, { recursive: true });
const sock = join(tmp, "camd.sock");

console.log(`camd-check: workdir ${tmp}`);
await run(CC, [
  "-O2",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-o",
  camdBin,
  CAMD_C,
  "-pthread",
  "-ljpeg",
  "-lpng",
  "-lz",
]);
check("camd compiles clean (-Wall -Wextra -Werror)", true);

// --- synthetic daemon -------------------------------------------------
const camd = spawn(camdBin, ["--synthetic", "--socket", sock, "--data", dataDir], {
  stdio: ["ignore", "pipe", "pipe"],
});
let camdLog = "";
camd.stdout.on("data", (c) => (camdLog += c.toString()));
camd.stderr.on("data", (c) => (camdLog += c.toString()));
const waitSocket = async (path, tries = 50) => {
  for (let i = 0; i < tries; i++) {
    if (existsSync(path)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};
check(
  "synthetic camd starts + creates socket",
  await waitSocket(sock),
  camdLog.slice(-500),
);

const client = new CamdClient(sock);
try {
  const status = await client.send("STATUS");
  check(
    "STATUS: synthetic available",
    status.ok === true && status.available === true && status.source === "synthetic",
    JSON.stringify(status),
  );
  const list = await client.send("LIST");
  check(
    "LIST: synthetic device listed",
    list.ok === true &&
      list.devices?.length === 1 &&
      list.devices[0].device === "synthetic",
    JSON.stringify(list),
  );

  const p1 = await client.send("PREVIEW");
  const p1png = p1.png ? readFileSync(p1.png) : null;
  const p1rgba = p1.rgba ? readFileSync(p1.rgba) : null;
  check(
    "PREVIEW 1: ok + PNG 640x360 + RGBA 640x360x4",
    p1.ok === true &&
      p1.available === true &&
      pngDims(p1png)?.width === 640 &&
      pngDims(p1png)?.height === 360 &&
      p1rgba?.length === 640 * 360 * 4,
    JSON.stringify({ width: p1.width, height: p1.height, png: p1.png, rgba: p1.rgba }),
  );
  const p2 = await client.send("PREVIEW");
  const p2png = p2.png ? readFileSync(p2.png) : null;
  check(
    "PREVIEW 2: new path (painter cache-bust) + frame differs",
    p2.ok === true && p2.png !== p1.png && p2png !== null && !p2png.equals(p1png),
    `p1=${p1.png} p2=${p2.png}`,
  );
  check(
    "PREVIEW 1 files pruned after PREVIEW 2",
    !existsSync(p1.png) && !existsSync(p1.rgba),
  );

  // --- live stream (shared-memory framebuffer) -----------------------
  const st1 = await client.send("STREAM_START");
  check(
    "STREAM_START: streaming + shm name + 640x360",
    st1.ok === true &&
      st1.streaming === true &&
      st1.available === true &&
      st1.width === 640 &&
      st1.height === 360 &&
      st1.shm === "/sevyn-camera-frame",
    JSON.stringify(st1),
  );
  const shmPath = "/dev/shm/sevyn-camera-frame";
  const readShmHeader = () => {
    const b = readFileSync(shmPath);
    return {
      magic: b.readBigUInt64LE(0),
      seq: b.readUInt32LE(8),
      width: b.readUInt32LE(12),
      height: b.readUInt32LE(16),
      timestampMs: b.readBigUInt64LE(24),
      frameNo: b.readBigUInt64LE(32),
    };
  };
  check("stream SHM segment exists", existsSync(shmPath));
  // The pump publishes the first frame a few ms after STREAM_START
  // returns — poll until it lands (up to 2 s) before asserting on
  // the header contents. Require an even seq too: a raw read can
  // catch the writer mid-frame (odd seq), and the header is only
  // complete once the writer closes it.
  let h1 = null;
  for (let i = 0; i < 40 && h1 === null; i++) {
    const h = readShmHeader();
    if (h.frameNo > 0n && h.seq % 2 === 0) h1 = h;
    else await new Promise((r) => setTimeout(r, 50));
  }
  check(
    "stream SHM header: magic + 640x360 + even seq",
    h1 !== null &&
      h1.magic === 0x5345565943414d46n &&
      h1.width === 640 &&
      h1.height === 360 &&
      h1.seq % 2 === 0 &&
      h1.frameNo > 0n,
    h1 === null
      ? "no complete frame published within 2 s"
      : `magic=${h1.magic.toString(16)} seq=${h1.seq} ${h1.width}x${h1.height} frame=${h1.frameNo}`,
  );
  // Frame rate: the pump targets ~30 fps. Measure over 2 s; the
  // floor is 20 fps (well above the old 1 fps poll cap, with
  // headroom for a loaded CI runner).
  await new Promise((r) => setTimeout(r, 2000));
  const h2 = readShmHeader();
  const streamFps = Number(h2.frameNo - h1.frameNo) / 2;
  check(
    "stream frame rate >= 20 fps over 2 s",
    h2.frameNo > h1.frameNo && streamFps >= 20,
    `frames ${h1.frameNo} -> ${h2.frameNo} (${streamFps} fps)`,
  );
  const stStatus = await client.send("STREAM_STATUS");
  check(
    "STREAM_STATUS: streaming + fps >= 20 + frame counter",
    stStatus.ok === true &&
      stStatus.streaming === true &&
      stStatus.fps >= 20 &&
      stStatus.frame >= Number(h2.frameNo),
    JSON.stringify(stStatus),
  );
  const stAgain = await client.send("STREAM_START");
  check(
    "STREAM_START again: idempotent, still streaming",
    stAgain.ok === true && stAgain.streaming === true,
    JSON.stringify(stAgain),
  );
  const stStop = await client.send("STREAM_STOP");
  check(
    "STREAM_STOP: streaming:false",
    stStop.ok === true && stStop.streaming === false,
    JSON.stringify(stStop),
  );
  const stStop2 = await client.send("STREAM_STOP");
  check(
    "STREAM_STOP again: idempotent",
    stStop2.ok === true && stStop2.streaming === false,
    JSON.stringify(stStop2),
  );
  const stStatus2 = await client.send("STREAM_STATUS");
  check(
    "STREAM_STATUS after stop: streaming:false",
    stStatus2.ok === true && stStatus2.streaming === false,
    JSON.stringify(stStatus2),
  );

  // --- encoder ring (continuous MJPEG) -------------------------------
  // Preview and encoder are two sinks on one pump: run both, prove
  // both advance, stop the encoder, prove the preview survives,
  // then walk the ring and decode a frame out of it.
  const enc1 = await client.send("ENC_START 640 360 30 80");
  check(
    "ENC_START: encoding + mjpeg + shm name + 640x360",
    enc1.ok === true &&
      enc1.encoding === true &&
      enc1.available === true &&
      enc1.width === 640 &&
      enc1.height === 360 &&
      enc1.codec === "mjpeg" &&
      enc1.shm === "/sevyn-camera-enc",
    JSON.stringify(enc1),
  );
  const stBoth = await client.send("STREAM_START");
  check(
    "STREAM_START beside encoder: streaming",
    stBoth.ok === true && stBoth.streaming === true,
    JSON.stringify(stBoth),
  );
  await new Promise((r) => setTimeout(r, 2000));
  const encStatus = await client.send("ENC_STATUS");
  check(
    "ENC_STATUS: encoding + fps >= 20 + frames/bytes counted",
    encStatus.ok === true &&
      encStatus.encoding === true &&
      encStatus.fps >= 20 &&
      encStatus.frame >= 40 &&
      encStatus.bytes > 100000,
    JSON.stringify(encStatus),
  );
  const stBothStatus = await client.send("STREAM_STATUS");
  check(
    "preview advances while encoder runs (one pump, two sinks)",
    stBothStatus.ok === true && stBothStatus.streaming === true && stBothStatus.fps >= 20,
    JSON.stringify(stBothStatus),
  );
  const encStop = await client.send("ENC_STOP");
  check(
    "ENC_STOP: encoding:false",
    encStop.ok === true && encStop.encoding === false,
    JSON.stringify(encStop),
  );
  const stAfterEnc = await client.send("STREAM_STATUS");
  check(
    "preview survives ENC_STOP",
    stAfterEnc.ok === true && stAfterEnc.streaming === true,
    JSON.stringify(stAfterEnc),
  );
  await client.send("STREAM_STOP");

  // Walk the ring now that the writer is stopped: header magic,
  // records back to back up to write_pos, monotonic frame numbers,
  // every payload a JPEG. Then DECODE one payload through the
  // daemon and check the pixels are a real picture (not uniform).
  const encShmPath = "/dev/shm/sevyn-camera-enc";
  check("encoder SHM segment exists", existsSync(encShmPath));
  const ring = readFileSync(encShmPath);
  const RING = 8 * 1024 * 1024;
  const encHeader = {
    magic: ring.readBigUInt64LE(0),
    seq: ring.readUInt32LE(8),
    width: ring.readUInt32LE(12),
    height: ring.readUInt32LE(16),
    writePos: ring.readUInt32LE(28),
    frameNo: ring.readBigUInt64LE(32),
  };
  let pos = 0;
  let records = 0;
  let lastFrameNo = 0n;
  let walkOk = true;
  let sampleJpeg = null;
  while (pos !== encHeader.writePos && records < 100000) {
    if (RING - pos < 24) {
      pos = 0;
      continue;
    }
    const len = ring.readUInt32LE(64 + pos);
    if (len === 0) {
      pos = 0;
      continue;
    }
    const flags = ring.readUInt32LE(64 + pos + 4);
    const frameNo = ring.readBigUInt64LE(64 + pos + 8);
    const jpeg = ring.subarray(64 + pos + 24, 64 + pos + len);
    if (
      len % 8 !== 0 ||
      (flags & 1) === 0 ||
      frameNo <= lastFrameNo ||
      jpeg[0] !== 0xff ||
      jpeg[1] !== 0xd8 ||
      jpegDims(jpeg)?.width !== 640 ||
      jpegDims(jpeg)?.height !== 360
    ) {
      walkOk = false;
      break;
    }
    if (sampleJpeg === null) sampleJpeg = Buffer.from(jpeg);
    lastFrameNo = frameNo;
    records++;
    pos += len;
    if (pos >= RING) pos = 0;
  }
  check(
    "encoder ring: magic + records walk to write_pos, all keyframe JPEGs",
    encHeader.magic === 0x5345565943414d45n &&
      encHeader.seq % 2 === 0 &&
      encHeader.width === 640 &&
      encHeader.height === 360 &&
      walkOk &&
      records >= 40 &&
      pos === encHeader.writePos &&
      lastFrameNo === encHeader.frameNo,
    `records=${records} frame=${encHeader.frameNo} pos=${pos} writePos=${encHeader.writePos}`,
  );
  const encShot = join(dataDir, "enc-frame.jpg");
  writeFileSync(encShot, sampleJpeg);
  const encDec = await client.send(
    `DECODE ${encShot} ${join(dataDir, "enc-frame.rgba")}`,
  );
  const encRgba = existsSync(join(dataDir, "enc-frame.rgba"))
    ? readFileSync(join(dataDir, "enc-frame.rgba"))
    : null;
  let distinct = 0;
  if (encRgba !== null) {
    const seen = new Set();
    for (let i = 0; i < encRgba.length; i += 4096) seen.add(encRgba[i]);
    distinct = seen.size;
  }
  check(
    "encoder frame DECODEs to a real picture (640x360, varied pixels)",
    encDec.ok === true &&
      encDec.width === 640 &&
      encDec.height === 360 &&
      encRgba !== null &&
      encRgba.length === 640 * 360 * 4 &&
      distinct > 8,
    JSON.stringify({ ...encDec, distinct }),
  );
  const badEnc = await client.send("ENC_START 641 360 30 80");
  check("ENC_START odd width rejected", badEnc.ok === false, JSON.stringify(badEnc));
  // Lease: no ENC_STATUS heartbeat for >5 s stops the encoder.
  await client.send("ENC_START 640 360 30 80");
  await new Promise((r) => setTimeout(r, 6000));
  const encLease = await client.send("ENC_STATUS");
  check(
    "encoder lease expiry stops encoding without a heartbeat",
    encLease.ok === true && encLease.encoding === false,
    JSON.stringify(encLease),
  );

  const shot = join(dataDir, "shot.jpg");
  const cap = await client.send(`CAPTURE ${shot}`);
  const jpg = existsSync(shot) ? readFileSync(shot) : null;
  const dims = jpg ? jpegDims(jpg) : null;
  check(
    "CAPTURE: valid JPEG 1280x720 on disk",
    cap.ok === true &&
      cap.path === shot &&
      jpg !== null &&
      jpg.length > 1024 &&
      jpg[jpg.length - 2] === 0xff &&
      jpg[jpg.length - 1] === 0xd9 &&
      dims?.width === 1280 &&
      dims?.height === 720,
    JSON.stringify({ ...cap, bytesOnDisk: jpg?.length, dims }),
  );

  const rgbaOut = join(dataDir, "decoded.rgba");
  const dec = await client.send(`DECODE ${shot} ${rgbaOut}`);
  const decPng = dec.png ? readFileSync(dec.png) : null;
  check(
    "DECODE: JPEG -> RGBA + PNG sidecar",
    dec.ok === true &&
      dec.available === true &&
      dec.width === 1280 &&
      dec.height === 720 &&
      existsSync(rgbaOut) &&
      readFileSync(rgbaOut).length === 1280 * 720 * 4 &&
      pngDims(decPng)?.width === 1280,
    JSON.stringify(dec),
  );

  writeFileSync(join(dataDir, "junk.bin"), Buffer.from("not a jpeg at all"));
  const badDec = await client.send(
    `DECODE ${join(dataDir, "junk.bin")} ${join(dataDir, "junk.rgba")}`,
  );
  check(
    "DECODE of non-JPEG: available:false, daemon alive",
    badDec.ok === true && badDec.available === false,
    JSON.stringify(badDec),
  );
  const badVerb = await client.send("BOGUS");
  check(
    "unknown verb: ok:false, daemon alive",
    badVerb.ok === false && typeof badVerb.error === "string",
  );
  const badCap = await client.send("CAPTURE relative/path.jpg");
  check("relative CAPTURE path rejected", badCap.ok === false, JSON.stringify(badCap));
  const alive = await client.send("STATUS");
  check("daemon alive after bad input", alive.ok === true && alive.available === true);
} finally {
  client.close();
}

// --- CLI through `sevyn camera` ----------------------------------------
if (process.env.SEVYN_CAMD_SKIP_CLI !== "1") {
  const sevynBin = join(tmp, "sevyn");
  await run(CC, [
    "-O2",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-o",
    sevynBin,
    SEVYN_C,
    "-lssl",
    "-lcrypto",
    "-lz",
  ]);
  check("sevyn CLI compiles clean (-Wall -Wextra -Werror)", true);
  const cli = (args) =>
    run(sevynBin, ["camera", "--socket", sock, ...args]).then(
      (r) => ({ code: 0, out: r.stdout }),
      (e) => ({ code: 1, out: e.message }),
    );
  // NOTE: the daemon above is still running; re-open a fresh client
  // connection through the CLI instead.
  const st = await cli(["status"]);
  let parsed = null;
  try {
    parsed = JSON.parse(st.out.trim());
  } catch {}
  check(
    "`sevyn camera status` exits 0 with synthetic JSON",
    st.code === 0 && parsed?.available === true && parsed?.source === "synthetic",
    st.out.trim().slice(0, 200),
  );
  const pv = await cli(["preview"]);
  let pvParsed = null;
  try {
    pvParsed = JSON.parse(pv.out.trim());
  } catch {}
  check(
    "`sevyn camera preview` exits 0 with a PNG path",
    pv.code === 0 &&
      pvParsed?.ok === true &&
      typeof pvParsed?.png === "string" &&
      existsSync(pvParsed.png),
    pv.out.trim().slice(0, 200),
  );
  const ss = await cli(["stream", "start"]);
  let ssParsed = null;
  try {
    ssParsed = JSON.parse(ss.out.trim());
  } catch {}
  check(
    "`sevyn camera stream start` exits 0, streaming",
    ss.code === 0 && ssParsed?.streaming === true,
    ss.out.trim().slice(0, 200),
  );
  const sst = await cli(["stream", "status"]);
  let sstParsed = null;
  try {
    sstParsed = JSON.parse(sst.out.trim());
  } catch {}
  check(
    "`sevyn camera stream status` exits 0, streaming",
    sst.code === 0 && sstParsed?.streaming === true,
    sst.out.trim().slice(0, 200),
  );
  const ssp = await cli(["stream", "stop"]);
  let sspParsed = null;
  try {
    sspParsed = JSON.parse(ssp.out.trim());
  } catch {}
  check(
    "`sevyn camera stream stop` exits 0, not streaming",
    ssp.code === 0 && sspParsed?.streaming === false,
    ssp.out.trim().slice(0, 200),
  );
  const shot2 = join(dataDir, "cli-shot.jpg");
  const cp = await cli(["capture", shot2]);
  let cpParsed = null;
  try {
    cpParsed = JSON.parse(cp.out.trim());
  } catch {}
  check(
    "`sevyn camera capture` exits 0 with a real JPEG",
    cp.code === 0 &&
      cpParsed?.ok === true &&
      existsSync(shot2) &&
      jpegDims(readFileSync(shot2))?.width === 1280,
    cp.out.trim().slice(0, 200),
  );
  const es = await cli(["enc", "start"]);
  let esParsed = null;
  try {
    esParsed = JSON.parse(es.out.trim());
  } catch {}
  check(
    "`sevyn camera enc start` exits 0, encoding",
    es.code === 0 && esParsed?.encoding === true && esParsed?.codec === "mjpeg",
    es.out.trim().slice(0, 200),
  );
  const est = await cli(["enc", "status"]);
  let estParsed = null;
  try {
    estParsed = JSON.parse(est.out.trim());
  } catch {}
  check(
    "`sevyn camera enc status` exits 0, encoding",
    est.code === 0 && estParsed?.encoding === true,
    est.out.trim().slice(0, 200),
  );
  const esp = await cli(["enc", "stop"]);
  let espParsed = null;
  try {
    espParsed = JSON.parse(esp.out.trim());
  } catch {}
  check(
    "`sevyn camera enc stop` exits 0, not encoding",
    esp.code === 0 && espParsed?.encoding === false,
    esp.out.trim().slice(0, 200),
  );
  const bad = await cli(["nonsense"]);
  check("`sevyn camera nonsense` exits 1 (usage)", bad.code === 1);
}

// --- no-device daemon ---------------------------------------------------
const sock2 = join(tmp, "camd-nodev.sock");
const dataDir2 = join(tmp, "data2");
mkdirSync(dataDir2, { recursive: true });
const camd2 = spawn(camdBin, ["--socket", sock2, "--data", dataDir2], {
  stdio: ["ignore", "pipe", "pipe"],
});
check("no-device camd starts", await waitSocket(sock2));
const client2 = new CamdClient(sock2);
try {
  const st2 = await client2.send("STATUS");
  check(
    "no-device STATUS: available:false, source none",
    st2.ok === true && st2.available === false && st2.source === "none",
    JSON.stringify(st2),
  );
  const pv2 = await client2.send("PREVIEW");
  check(
    "no-device PREVIEW: available:false, not an error",
    pv2.ok === true && pv2.available === false,
    JSON.stringify(pv2),
  );
  const cp2 = await client2.send("CAPTURE");
  check(
    "no-device CAPTURE: ok:false (never fakes a photo)",
    cp2.ok === false,
    JSON.stringify(cp2),
  );
  const enc2 = await client2.send("ENC_START");
  check(
    "no-device ENC_START: encoding:false, available:false (never fakes a stream)",
    enc2.ok === true && enc2.encoding === false && enc2.available === false,
    JSON.stringify(enc2),
  );
  const l2 = await client2.send("LIST");
  check(
    "no-device LIST: empty",
    l2.ok === true && l2.devices?.length === 0,
    JSON.stringify(l2),
  );
} finally {
  client2.close();
}

// --- shutdown -----------------------------------------------------------
const client3 = new CamdClient(sock);
try {
  const sd = await client3.send("SHUTDOWN");
  check("SHUTDOWN replies ok", sd.ok === true);
} finally {
  client3.close();
}
const exited = await new Promise((resolve) => {
  const t = setTimeout(() => resolve(false), 5_000);
  camd.once("exit", (code) => {
    clearTimeout(t);
    resolve(code === 0);
  });
});
check("synthetic camd exits 0 on SHUTDOWN", exited);
const exited2 = await new Promise((resolve) => {
  const t = setTimeout(() => resolve(false), 5_000);
  camd2.once("exit", (code) => {
    clearTimeout(t);
    resolve(code === 0);
  });
  camd2.kill("SIGTERM");
});
check("no-device camd exits 0 on SIGTERM", exited2);

if (failures > 0) {
  console.log(`camd-check: ${failures} FAILURE(S)`);
  process.exit(1);
}
console.log("camd-check: all green");
