// SevynOS v2 — real livekit-server test helper (no mocks).
//
// Downloads the REAL livekit-server (the exact version prod runs),
// sha256-checks it, and starts it locally in --dev mode for the
// native-media test. --dev uses the well-known dev key/secret
// ("devkey" / "secret"); the test mints JWTs with hand-rolled
// HS256 against those (the same claims AccessToken produces).
//
// The server binary is cached under LIVEKIT_SERVER_CACHE (default
// os.tmpdir()/sevyn-livekit-server) so repeat runs do not
// re-download the 19 MB tarball; a cached tarball whose sha256
// does not match is re-downloaded. The binary is never committed
// to the repo.

import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LIVEKIT_VERSION = "1.13.10"; // exact prod version
export const LIVEKIT_API_KEY = "devkey";
export const LIVEKIT_API_SECRET = "secret";
const TARBALL = `livekit_${LIVEKIT_VERSION}_linux_amd64.tar.gz`;
const TARBALL_URL = `https://github.com/livekit/livekit/releases/download/v${LIVEKIT_VERSION}/${TARBALL}`;
// From the v1.13.10 release's checksums.txt (verified 2026-12-05).
const TARBALL_SHA256 = "c25a3e45fb922e9a93c6443d10c0ed041ba64342097e38632331736630283165";
const PORT = 7880;

const cacheDir = () =>
  process.env.LIVEKIT_SERVER_CACHE || path.join(os.tmpdir(), "sevyn-livekit-server");

async function sha256(file) {
  const hash = crypto.createHash("sha256");
  hash.update(await fs.readFile(file));
  return hash.digest("hex");
}

async function download(url, dest) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download ${url} failed: HTTP ${res.status}`);
  await fs.writeFile(dest, Buffer.from(await res.arrayBuffer()));
}

async function ensureBinary() {
  const dir = cacheDir();
  await fs.mkdir(dir, { recursive: true });
  const bin = path.join(dir, "livekit-server");
  const tarball = path.join(dir, TARBALL);
  let ok = false;
  try {
    ok = (await sha256(tarball)) === TARBALL_SHA256;
  } catch {
    ok = false;
  }
  if (!ok) {
    console.log(`livekit-server: downloading ${TARBALL} ...`);
    await download(TARBALL_URL, tarball);
    if ((await sha256(tarball)) !== TARBALL_SHA256) {
      throw new Error(`livekit-server: sha256 mismatch on ${TARBALL}`);
    }
  }
  try {
    await fs.access(bin, fs.constants.X_OK);
    return bin;
  } catch {
    /* not extracted yet */
  }
  // --no-same-owner: the tarball records uid/gid 1001; a runner
  // that cannot chown to it (sandbox user namespace, some CI
  // users) must not fail the extraction.
  await new Promise((resolve, reject) => {
    execFile("tar", ["--no-same-owner", "-xzf", tarball, "-C", dir], (e) =>
      e ? reject(e) : resolve(),
    );
  });
  await fs.chmod(bin, 0o755);
  return bin;
}

async function waitForPort(port, timeoutMs = 30000) {
  const t0 = Date.now();
  for (;;) {
    const up = await new Promise((resolve) => {
      const s = net.connect(port, "127.0.0.1");
      s.on("connect", () => {
        s.end();
        resolve(true);
      });
      s.on("error", () => resolve(false));
    });
    if (up) return;
    if (Date.now() - t0 > timeoutMs) {
      throw new Error(`livekit-server: port ${port} did not open in ${timeoutMs} ms`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

/* Start a real livekit-server in --dev mode. Returns
 * { url, stop } — url is the ws:// URL rooms connect to. */
export async function startLiveKitServer() {
  const bin = await ensureBinary();
  const proc = spawn(bin, ["--dev"], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  proc.stdout.on("data", (d) => (output += d.toString()));
  proc.stderr.on("data", (d) => (output += d.toString()));
  const exited = new Promise((resolve) => proc.on("exit", (code) => resolve(code)));
  try {
    await Promise.race([
      waitForPort(PORT),
      exited.then((code) => {
        throw new Error(
          `livekit-server exited early (code ${code}): ${output.slice(-500)}`,
        );
      }),
    ]);
  } catch (e) {
    proc.kill("SIGKILL");
    throw e;
  }
  return {
    url: `ws://127.0.0.1:${PORT}`,
    async stop() {
      proc.kill("SIGTERM");
      const code = await Promise.race([
        exited,
        new Promise((r) => setTimeout(() => r("timeout"), 5000)),
      ]);
      if (code === "timeout") proc.kill("SIGKILL");
    },
  };
}
