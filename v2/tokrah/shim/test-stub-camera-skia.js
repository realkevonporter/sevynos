"use strict";
// Node test for W7 Wave C: vision-camera over camd (mocked
// Sevyn.camera* host) + Skia subset (color/path/paint, primitives,
// CPU raster snapshot PNG). Run:
//   node v2/tokrah/shim/test-stub-camera-skia.js
const assert = require("node:assert/strict");
const Module = require("node:module");

let currentInstance = null;
const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat() };
  },
  useRef(initial) {
    const inst = currentInstance;
    const index = inst.index++;
    if (!inst.slots[index]) inst.slots[index] = { current: initial };
    return inst.slots[index];
  },
  useState(initial) {
    const inst = currentInstance;
    const index = inst.index++;
    if (!inst.slots[index]) {
      const slot = { value: initial };
      slot.setter = (next) => {
        slot.value = typeof next === "function" ? next(slot.value) : next;
      };
      inst.slots[index] = slot;
    }
    return [inst.slots[index].value, inst.slots[index].setter];
  },
  useMemo(fn) {
    currentInstance.index++;
    return fn();
  },
  useEffect(fn) {
    const inst = currentInstance;
    const index = inst.index++;
    if (!inst.effects[index]) inst.effects[index] = fn;
  },
};
function makeInstance() {
  return { slots: [], effects: [], index: 0 };
}
function render(inst, fn) {
  currentInstance = inst;
  inst.index = 0;
  const out = fn();
  currentInstance = null;
  return out;
}
const RNStub = {
  View: function View() {},
  Text: function Text() {},
  Image: function Image() {},
};
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "react") return ReactStub;
  if (request === "react-native") return RNStub;
  return originalLoad.call(this, request, ...args);
};

// Mock camd host.
const calls = [];
let failStarts = 0;
globalThis.Sevyn = {
  hasPermission: (name) => name === "camera" || name === "microphone",
  cameraStatus: () =>
    Promise.resolve(
      JSON.stringify({
        ok: true,
        available: true,
        source: "v4l2",
        device: "/dev/video0",
        formats: [],
        width: 1280,
        height: 720,
      }),
    ),
  cameraStreamStart: (w, h) => {
    calls.push(["start", w, h]);
    if (failStarts > 0) {
      failStarts--;
      return Promise.resolve(JSON.stringify({ ok: false, error: "camd still starting" }));
    }
    return Promise.resolve(
      JSON.stringify({
        ok: true,
        streaming: true,
        available: true,
        width: w,
        height: h,
        frame: 1,
        fps: 30,
      }),
    );
  },
  cameraStreamStop: () => {
    calls.push(["stop"]);
    return Promise.resolve(
      JSON.stringify({ ok: true, streaming: false, available: true }),
    );
  },
  cameraStreamStatus: () =>
    Promise.resolve(
      JSON.stringify({
        ok: true,
        streaming: true,
        available: true,
        frame: 9,
        fps: 30,
      }),
    ),
  cameraCapture: () =>
    Promise.resolve(
      JSON.stringify({
        ok: true,
        path: "/data/camera/shot.jpg",
        width: 1280,
        height: 720,
        bytes: 12345,
        timestamp: 42,
      }),
    ),
};
const Vision = require("./stub-vision-camera");
const ArEffects = require("./stub-ar-effects");
const SkiaMod = require("./stub-skia");
Module._load = originalLoad;

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log("ok - " + name);
}

(async () => {
  // Permissions reflect manifest grants (camera + microphone).
  check("camera permission granted", Vision.useCameraPermission().hasPermission === true);
  check(
    "mic permission granted",
    Vision.useMicrophonePermission().hasPermission === true,
  );
  check(
    "VisionCamera statics",
    Vision.VisionCamera.cameraPermissionStatus === "authorized" &&
      Vision.VisionCamera.microphonePermissionStatus === "authorized",
  );

  // Device hook resolves real camd device.
  const devInst = makeInstance();
  let device = render(devInst, () => Vision.useCameraDevice("back"));
  check("device undefined while probing", device === undefined);
  devInst.effects.find(Boolean)();
  await new Promise((r) => setTimeout(r, 5));
  device = render(devInst, () => Vision.useCameraDevice("back"));
  check(
    "device from camd",
    device && device.id === "/dev/video0" && device.position === "back",
  );

  // Camera starts stream, paints camera:live, stops on cleanup.
  const camInst = makeInstance();
  let started = 0;
  let previewStarted = 0;
  let previewStopped = 0;
  let tree = render(camInst, () =>
    Vision.Camera({
      isActive: true,
      style: { flex: 1 },
      onStarted: () => started++,
      onPreviewStarted: () => previewStarted++,
      onPreviewStopped: () => previewStopped++,
    }),
  );
  const placeholder = tree.children.find((c) => c && c.type === RNStub.View);
  const placeholderText =
    placeholder && placeholder.children.find((c) => c && c.type === RNStub.Text);
  check(
    "camera placeholder is black with honest status, never blank white",
    !!placeholder &&
      placeholder.props.style.backgroundColor === "#000000" &&
      !!placeholderText &&
      placeholderText.children[0] === "Starting camera…",
  );
  const cleanup = camInst.effects.find(Boolean)();
  await new Promise((r) => setTimeout(r, 5));
  tree = render(camInst, () =>
    Vision.Camera({
      isActive: true,
      style: { flex: 1 },
      onPreviewStarted: () => previewStarted++,
      onPreviewStopped: () => previewStopped++,
    }),
  );
  const img = tree.children.find((c) => c && c.type === RNStub.Image);
  check("preview paints camera:live", !!img && img.props.source.uri === "camera:live");
  check(
    "onStarted fired + streamStart 1280x720",
    started === 1 && calls.some((c) => c[0] === "start" && c[1] === 1280),
  );
  check(
    "onPreviewStarted fired (v5 contract Tokrah gates shutter on)",
    previewStarted === 1,
  );
  cleanup();
  check("onPreviewStopped fired on cleanup", previewStopped === 1);
  check(
    "cleanup stops stream",
    calls.some((c) => c[0] === "stop"),
  );

  // Stream start failure retries instead of terminal black.
  failStarts = 1;
  const retryInst = makeInstance();
  let retryPreviewStarted = 0;
  render(retryInst, () =>
    Vision.Camera({
      isActive: true,
      style: { flex: 1 },
      onPreviewStarted: () => retryPreviewStarted++,
    }),
  );
  const retryCleanup = retryInst.effects.find(Boolean)();
  await new Promise((r) => setTimeout(r, 800));
  check("stream start retries after failure", retryPreviewStarted === 1);
  retryCleanup();

  // Exact Tokrah VisionCameraCapture calls: options into both
  // output hooks, settings/callbacks into capturePhoto, then
  // saveToTemporaryFileAsync + dispose on the PhotoFile.
  const photoInst = makeInstance();
  const photo = render(photoInst, () =>
    Vision.usePhotoOutput({
      targetResolution: Vision.CommonResolutions.QHD_4_3,
      containerFormat: "jpeg",
      quality: 0.92,
    }),
  );
  const shot = await photo.capturePhoto({ flashMode: "off" }, {});
  check(
    "capturePhoto file",
    shot.path === "/data/camera/shot.jpg" && shot.width === 1280,
  );
  check(
    "capturePhoto temporary-file contract",
    shot.orientation === "up" &&
      (await shot.saveToTemporaryFileAsync()) === "/data/camera/shot.jpg",
  );
  shot.dispose();
  await assert.rejects(shot.saveToTemporaryFileAsync(), /disposed/);
  check("capturePhoto dispose contract", true);

  const videoInst = makeInstance();
  const video = render(videoInst, () =>
    Vision.useVideoOutput({
      targetResolution: Vision.CommonResolutions.FHD_16_9,
      enableAudio: false,
      fileType: "mp4",
    }),
  );
  const recorder = await video.createRecorder({ maxDuration: 180 });
  check(
    "createRecorder Recorder shape",
    recorder.isRecording === false &&
      recorder.recordedFileSize === 0 &&
      typeof recorder.startRecording === "function" &&
      typeof recorder.stopRecording === "function" &&
      typeof recorder.cancelRecording === "function",
  );
  await assert.rejects(
    recorder.startRecording(
      () => {},
      () => {},
    ),
    /not available/,
  );
  await recorder.stopRecording();
  await recorder.cancelRecording();
  await assert.rejects(video.startRecording(), /not available/);
  check("video record honest error", true);

  check(
    "AR catalogue filters are real mappable data",
    Array.isArray(ArEffects.CATALOGUE_FILTERS) &&
      ArEffects.CATALOGUE_FILTERS.length === 13 &&
      ArEffects.CATALOGUE_FILTERS.map((effect) => effect.id).includes("noir") &&
      ArEffects.getEffectById("warm-sunset").name === "Warm Sunset",
  );

  // Skia color/path/paint.
  const { Skia } = SkiaMod;
  check("Color hex", Math.abs(Skia.Color("#ff8000")[1] - 128 / 255) < 0.001);
  check("Color rgba", Skia.Color("rgba(255,0,0,0.5)")[3] === 0.5);
  const path = Skia.Path.Make();
  path.moveTo(0, 0);
  path.lineTo(10, 0);
  path.lineTo(10, 10);
  path.close();
  check(
    "path bounds/svg",
    path.getBounds().width === 10 && path.toSVGString() === "M0 0 L10 0 L10 10 Z",
  );
  const svgPath = Skia.Path.MakeFromSVGString("M1 2 L3 4 Z");
  check("path from SVG", svgPath.countPoints() === 2);
  const paint = Skia.Paint();
  paint.setColor("#00ff00");
  paint.setStrokeWidth(3);
  check("paint state", paint.getColor()[1] === 1 && paint.getStrokeWidth() === 3);

  // Primitives paint real RN views.
  const rect = SkiaMod.Rect({ x: 5, y: 6, width: 20, height: 10, color: "#ff0000" });
  check(
    "Rect paints",
    rect.type === RNStub.View &&
      rect.props.style.backgroundColor === "rgba(255,0,0,1)" &&
      rect.props.style.left === 5,
  );
  const text = SkiaMod.Text({
    x: 0,
    y: 20,
    text: "Hi",
    color: "#ffffff",
    font: SkiaMod.matchFont({ fontSize: 16 }),
  });
  check("Text paints RN Text", text.type === RNStub.Text && text.children[0] === "Hi");

  // Canvas snapshot: raster + PNG signature + base64.
  const canvasInst = makeInstance();
  const ref = { current: null };
  const children = [
    ReactStub.createElement(SkiaMod.Fill, { color: "#0000ff" }),
    ReactStub.createElement(SkiaMod.Rect, {
      x: 0,
      y: 0,
      width: 4,
      height: 4,
      color: "#ff0000",
    }),
    ReactStub.createElement(SkiaMod.Circle, { cx: 8, cy: 8, r: 3, color: "#00ff00" }),
  ];
  const canvasTree = render(canvasInst, () =>
    SkiaMod.Canvas({ ref, style: { width: 16, height: 16 }, children }),
  );
  canvasTree.props.onLayout({ nativeEvent: { layout: { width: 16, height: 16 } } });
  canvasInst.effects.find(Boolean)();
  check("canvas ref installed", !!ref.current);
  const snap = ref.current.makeImageSnapshot();
  const bytes = snap.encodeToBytes();
  check("snapshot PNG", bytes[0] === 137 && bytes[1] === 80 && snap.width() === 16);
  check("snapshot base64", snap.encodeToBase64().startsWith("iVBOR"));
  const px = SkiaMod.__test.rasterize(
    SkiaMod.__test.recordScene(children, 0, 0, []),
    16,
    16,
  );
  check("raster red corner", px[0] === 255 && px[1] === 0 && px[2] === 0);
  const center = (8 * 16 + 8) * 4;
  check("raster green circle", px[center + 1] === 255);
  const corner = (15 * 16 + 15) * 4;
  check("raster blue fill", px[corner + 2] === 255);

  console.log("CAMERA/SKIA TEST PASSED (" + passed + " checks)");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
