"use strict";
// Node test for the Sevyn camera adapter (mock Sevyn host).
// Run: node test/camera-test.js   (from v2/rn/renderer; no react
// needed — the adapter only talks to the Sevyn.camera* host
// functions, which the mock implements as a fake in-memory camd
// speaking the daemon's real reply shapes, including available:false
// on a camera-less device and {ok:false, code, error} failures.)
const assert = require("node:assert/strict");

let passed = 0;
async function checkAsync(name, fn) {
  await fn();
  passed++;
  console.log("ok - " + name);
}

// --- fake camd -----------------------------------------------------
function makeFakeCamd({ available = true } = {}) {
  const calls = [];
  let streaming = false;
  let encoding = false;
  const line = (obj) => Promise.resolve(JSON.stringify(obj));
  return {
    calls,
    cameraStatus() {
      calls.push(["cameraStatus"]);
      return line(
        available
          ? {
              ok: true,
              available: true,
              source: "synthetic",
              device: null,
              formats: ["SYNTH"],
              width: 1280,
              height: 720,
            }
          : {
              ok: true,
              available: false,
              source: "none",
              device: null,
              formats: [],
              width: 0,
              height: 0,
            },
      );
    },
    cameraList() {
      calls.push(["cameraList"]);
      return line({
        ok: true,
        devices: available
          ? [{ device: "synthetic", name: "Synthetic test pattern", formats: ["SYNTH"] }]
          : [],
      });
    },
    cameraStreamStart(w, h) {
      calls.push(["cameraStreamStart", w, h]);
      if (!available)
        return line({
          ok: true,
          streaming: false,
          available: false,
          width: w,
          height: h,
        });
      streaming = true;
      return line({
        ok: true,
        streaming: true,
        available: true,
        width: w || 640,
        height: h || 360,
        shm: "/sevyn-camera-frame",
        source: "synthetic",
      });
    },
    cameraStreamStop() {
      calls.push(["cameraStreamStop"]);
      streaming = false;
      return line({ ok: true, streaming: false });
    },
    cameraStreamStatus() {
      calls.push(["cameraStreamStatus"]);
      return line({
        ok: true,
        streaming,
        available,
        width: streaming ? 640 : 0,
        height: streaming ? 360 : 0,
        frame: 120,
        fps: streaming ? 30 : 0,
        shm: "/sevyn-camera-frame",
      });
    },
    cameraCapture(path) {
      calls.push(["cameraCapture", path]);
      if (!available)
        return line({
          ok: false,
          error: "No usable Video4Linux capture device was detected.",
        });
      return line({
        ok: true,
        path: path || "/data/camera/camera-1.jpg",
        width: 1280,
        height: 720,
        bytes: 12345,
        timestamp: 1,
      });
    },
    cameraEncStart(w, h, fps, quality) {
      calls.push(["cameraEncStart", w, h, fps, quality]);
      if (!available)
        return line({ ok: true, encoding: false, available: false, width: w, height: h });
      encoding = true;
      return line({
        ok: true,
        encoding: true,
        available: true,
        width: w || 1280,
        height: h || 720,
        fps,
        quality,
        codec: "mjpeg",
        shm: "/sevyn-camera-enc",
        source: "synthetic",
      });
    },
    cameraEncStop() {
      calls.push(["cameraEncStop"]);
      encoding = false;
      return line({ ok: true, encoding: false });
    },
    cameraEncStatus() {
      calls.push(["cameraEncStatus"]);
      return line({
        ok: true,
        encoding,
        available,
        width: encoding ? 1280 : 0,
        height: encoding ? 720 : 0,
        fps: encoding ? 30 : 0,
        quality: encoding ? 80 : 0,
        frame: 240,
        bytes: 987654,
        codec: "mjpeg",
        shm: "/sevyn-camera-enc",
      });
    },
  };
}

const { CamdError, SevynCamera } = require("../sevyn-camera");

(async () => {
  const fake = makeFakeCamd();
  globalThis.Sevyn = fake;

  await checkAsync("status: synthetic available", async () => {
    const s = await SevynCamera.status();
    assert.equal(s.available, true);
    assert.equal(s.source, "synthetic");
    assert.deepEqual(s.formats, ["SYNTH"]);
  });
  await checkAsync("list: one device", async () => {
    const devices = await SevynCamera.list();
    assert.equal(devices.length, 1);
    assert.equal(devices[0].device, "synthetic");
  });
  await checkAsync("streamStart default + liveSource", async () => {
    const s = await SevynCamera.streamStart();
    assert.equal(s.streaming, true);
    assert.equal(s.width, 640);
    assert.equal(s.liveSource, "camera:live");
    assert.equal(SevynCamera.liveSource(), "camera:live");
  });
  await checkAsync("streamStatus: fps/frame from daemon", async () => {
    const s = await SevynCamera.streamStatus();
    assert.equal(s.fps, 30);
    assert.equal(s.frame, 120);
  });
  await checkAsync("encStart defaults 1280x720/30/80 via daemon", async () => {
    const s = await SevynCamera.encStart();
    assert.equal(s.encoding, true);
    assert.equal(s.codec, "mjpeg");
    assert.equal(s.shm, "/sevyn-camera-enc");
    assert.deepEqual(fake.calls[fake.calls.length - 1], ["cameraEncStart", 0, 0, 30, 80]);
  });
  await checkAsync("encStatus: counters", async () => {
    const s = await SevynCamera.encStatus();
    assert.equal(s.frame, 240);
    assert.equal(s.bytes, 987654);
  });
  await checkAsync("capture explicit + default path", async () => {
    const a = await SevynCamera.capture("/data/photos/shot.jpg");
    assert.equal(a.path, "/data/photos/shot.jpg");
    const b = await SevynCamera.capture();
    assert.equal(b.path, "/data/camera/camera-1.jpg");
  });
  await checkAsync("encStop/streamStop resolve stopped shapes", async () => {
    assert.equal((await SevynCamera.encStop()).encoding, false);
    assert.equal((await SevynCamera.streamStop()).streaming, false);
  });

  // Validation rejects before any host call.
  await checkAsync("guards reject without host calls", async () => {
    const before = fake.calls.length;
    const bad = [
      () => SevynCamera.streamStart({ width: 641, height: 360 }),
      () => SevynCamera.streamStart({ width: 640 }),
      () => SevynCamera.encStart({ fps: 0 }),
      () => SevynCamera.encStart({ fps: 61 }),
      () => SevynCamera.encStart({ quality: 101 }),
      () => SevynCamera.capture("relative/shot.jpg"),
      () => SevynCamera.capture("/data/shot.jpg\nSHUTDOWN"),
    ];
    for (const fn of bad) {
      await assert.rejects(fn(), (err) => {
        assert.ok(err instanceof CamdError);
        assert.equal(err.code, "bad-argument");
        return true;
      });
    }
    assert.equal(fake.calls.length, before);
  });

  // Camera-less device: available:false resolves, capture rejects.
  await checkAsync("no camera: available:false, capture rejects", async () => {
    globalThis.Sevyn = makeFakeCamd({ available: false });
    assert.equal((await SevynCamera.status()).available, false);
    assert.equal((await SevynCamera.streamStart()).streaming, false);
    assert.equal((await SevynCamera.encStart()).encoding, false);
    await assert.rejects(SevynCamera.capture(), (err) => {
      assert.ok(err instanceof CamdError);
      return true;
    });
  });

  // Permission denied + missing host surface as stable codes.
  await checkAsync("permission-denied passes through", async () => {
    globalThis.Sevyn = {
      cameraStatus: () =>
        Promise.resolve(
          JSON.stringify({
            ok: false,
            code: "permission-denied",
            error: "This app does not have the camera permission.",
          }),
        ),
    };
    await assert.rejects(SevynCamera.status(), (err) => {
      assert.equal(err.code, "permission-denied");
      return true;
    });
  });
  await checkAsync("missing host: camera-unavailable", async () => {
    globalThis.Sevyn = {};
    await assert.rejects(SevynCamera.status(), (err) => {
      assert.equal(err.code, "camera-unavailable");
      return true;
    });
  });

  console.log(`camera-test: ${passed} passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
