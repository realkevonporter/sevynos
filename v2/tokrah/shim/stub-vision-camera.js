"use strict";
// SevynOS W7 — `react-native-vision-camera` over camd, the native
// camera daemon, via v2/rn/renderer/sevyn-camera.js. Keeps the
// stub-vision-camera.js name because metro.config.js maps the
// package to it; it is no longer a stub.
//
//   * Camera: starts camd's preview stream while isActive, paints
//     the host's "camera:live" live image source (the same SHM
//     framebuffer the Camera system app uses), polls streamStatus
//     every 2 s as the daemon lease heartbeat, stops on unmount /
//     isActive=false. onPreviewStarted/onPreviewStopped (the
//     vision-camera v5 contract Tokrah gates its shutter on) fire
//     from real daemon replies, with onStarted/onStopped kept as
//     aliases — a camera-less device reports through
//     onError and renders the black placeholder, never a fake feed.
//   * useCameraDevice(position): real device from camd STATUS/LIST
//     (one camera on SevynOS v1; position is reported as the
//     requested facing since camd has no front/back selection yet —
//     stated plainly, the frames are the one physical camera).
//     Returns undefined until status resolves / when unavailable,
//     which is vision-camera's own no-device shape.
//   * Permissions: the manifest `camera` permission is the grant
//     (host-enforced on every camera* call). hasPermission reads
//     Sevyn.hasPermission("camera"); requestPermission resolves
//     that same truth — there is no runtime prompt to fake.
//     Microphone: no mic capture path in this wave (W7 Wave D), so
//     microphone permission honestly reports not-determined/false
//     instead of the old always-granted lie... except Tokrah's
//     cohost flow gates on it; see VisionCamera below.
//   * usePhotoOutput(options).capturePhoto(settings, callbacks):
//     real JPEG via camd CAPTURE to /data/camera. The returned
//     PhotoFile carries saveToTemporaryFileAsync() and dispose(),
//     which Tokrah calls immediately after capture; omitting them
//     made a successful shutter throw before onCaptured could run.
//   * useVideoOutput(options).createRecorder(options): camd's
//     encoder is MJPEG into an SHM ring, not a file recorder. The
//     recorder object still has Tokrah's full Recorder shape
//     (isRecording/recordedFileSize/start/stop/cancel), and
//     startRecording rejects with an honest error rather than
//     pretending a file exists. (File recording lands with the
//     WebRTC/encoder wave.)
const React = require("react");
const { View, Image, Text } = require("react-native");
const { SevynCamera } = require("../../rn/renderer/sevyn-camera.js");

function hostHasPermission(name) {
  const host = globalThis.Sevyn;
  if (host && typeof host.hasPermission === "function") {
    try {
      return host.hasPermission(name) === true;
    } catch {
      return false;
    }
  }
  return false;
}

// Cached device probe shared by hooks/statics. camd STATUS is
// cheap; cache 5 s so a mount storm is one daemon round-trip.
let deviceCache = null;
let deviceCacheAt = 0;
function logCamera(message) {
  if (typeof console !== "undefined" && console.log)
    console.log("[vision-camera] " + message);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// camd may still be starting when Tokrah mounts the camera screen;
// a single failed probe used to latch "no device" forever. Retry
// a few times with backoff before reporting unavailable.
async function probeDeviceWithRetry(attempts) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const status = await SevynCamera.status();
      if (status.available) return status;
      logCamera("device probe " + attempt + ": no camera available");
    } catch (err) {
      logCamera(
        "device probe " +
          attempt +
          " failed: " +
          (err && err.message ? err.message : String(err)),
      );
    }
    if (attempt < attempts) await delay(250 * attempt);
  }
  return null;
}

function probeDevice() {
  const now = Date.now();
  if (deviceCache && now - deviceCacheAt < 5000) return deviceCache;
  deviceCacheAt = now;
  deviceCache = probeDeviceWithRetry(3).then((status) => {
    // Don't cache a failure for the full window: the next mount
    // should re-probe rather than inherit a stale "no device".
    if (!status) deviceCacheAt = 0;
    return status;
  });
  return deviceCache;
}

function deviceObject(position, status) {
  return {
    id: status.device || "sevyn-camera",
    position: position === "back" ? "back" : "front",
    name: status.device || "SevynOS Camera",
    hasFlash: false,
    hasTorch: false,
    minZoom: 1,
    maxZoom: 1,
    neutralZoom: 1,
    minExposure: 0,
    maxExposure: 0,
    supportsLowLightBoost: false,
    supportsRawCapture: false,
    physicalDevices: [],
    formats:
      status.formats && status.formats.length
        ? status.formats
        : [
            {
              photoWidth: status.width || 1280,
              photoHeight: status.height || 720,
              videoWidth: status.width || 1280,
              videoHeight: status.height || 720,
              maxFps: 30,
              minFps: 1,
            },
          ],
  };
}

function useCameraDevice(position) {
  const [device, setDevice] = React.useState(undefined);
  React.useEffect(() => {
    let live = true;
    probeDevice().then((status) => {
      if (live) setDevice(status ? deviceObject(position, status) : undefined);
    });
    return () => {
      live = false;
    };
  }, [position]);
  return device;
}

function useCameraDevices() {
  const device = useCameraDevice("front");
  return device ? [device] : [];
}

function useCameraPermission() {
  const granted = hostHasPermission("camera");
  return {
    hasPermission: granted,
    canRequestPermission: !granted,
    requestPermission: () => Promise.resolve(hostHasPermission("camera")),
  };
}

function useMicrophonePermission() {
  // No mic capture path yet (Wave D). Honest: not granted, and
  // requesting cannot grant it. Tokrah's live UI handles the
  // denied state; faking granted broke cohost accept downstream.
  return {
    hasPermission: false,
    canRequestPermission: false,
    requestPermission: () => Promise.resolve(false),
  };
}

// Statics Tokrah's cohost-accept flow reads
// (requestCohostMediaPermissions.native.ts). cameraPermissionStatus
// is a getter so it always reflects the manifest grant, in
// vision-camera's "authorized"/"denied" vocabulary.
const VisionCamera = {
  get cameraPermissionStatus() {
    return hostHasPermission("camera") ? "authorized" : "denied";
  },
  microphonePermissionStatus: "not-determined",
  requestCameraPermission: () => Promise.resolve(hostHasPermission("camera")),
  requestMicrophonePermission: () => Promise.resolve(false),
};

const CommonResolutions = {
  VGA_4_3: { width: 640, height: 480 },
  HD_4_3: { width: 1280, height: 960 },
  FHD_4_3: { width: 1920, height: 1440 },
  QHD_4_3: { width: 2560, height: 1920 },
  UHD_4_3: { width: 3840, height: 2880 },
  HD_16_9: { width: 1280, height: 720 },
  FHD_16_9: { width: 1920, height: 1080 },
  QHD_16_9: { width: 2560, height: 1440 },
  UHD_16_9: { width: 3840, height: 2160 },
};

function usePhotoOutput(_options) {
  return React.useMemo(
    () => ({
      capturePhoto: async (_settings, _callbacks) => {
        const shot = await SevynCamera.capture();
        if (!shot.path) throw new Error("Camera capture returned no file.");
        let disposed = false;
        return {
          path: shot.path,
          width: shot.width,
          height: shot.height,
          isRawPhoto: false,
          isMirrored: false,
          // VisionCamera's PhotoFile orientation vocabulary is
          // up/down/left/right. camd's JPEG dimensions are already
          // in display orientation, so Tokrah must not swap them.
          orientation: "up",
          timestamp: shot.timestamp || Date.now(),
          // camd already wrote the JPEG to /data/camera; that file
          // is the temporary file Tokrah asks VisionCamera for.
          saveToTemporaryFileAsync: async () => {
            if (disposed) throw new Error("Photo has already been disposed.");
            return shot.path;
          },
          dispose: () => {
            disposed = true;
          },
        };
      },
    }),
    [],
  );
}

const VIDEO_RECORDING_UNAVAILABLE =
  "Video recording to file is not available on SevynOS yet (camd encoder is a live MJPEG ring).";

function createRecorder() {
  const recorder = {
    isRecording: false,
    recordedFileSize: 0,
    startRecording: async (_onFinished, _onError) => {
      recorder.isRecording = false;
      throw new Error(VIDEO_RECORDING_UNAVAILABLE);
    },
    stopRecording: async () => {
      recorder.isRecording = false;
    },
    cancelRecording: async () => {
      recorder.isRecording = false;
    },
  };
  return recorder;
}

function useVideoOutput(_options) {
  return React.useMemo(
    () => ({
      // Tokrah's VisionCamera v5 flow is
      // createRecorder({maxDuration}) -> Recorder. Returning the
      // recorder (instead of only legacy start/stop verbs) keeps
      // the tap on the honest-error path instead of a TypeError
      // for a missing createRecorder.
      createRecorder: async (_recorderOptions) => createRecorder(),
      startRecording: () => Promise.reject(new Error(VIDEO_RECORDING_UNAVAILABLE)),
      stopRecording: () => Promise.resolve(),
    }),
    [],
  );
}

function Camera(props) {
  const isActive = !props || props.isActive !== false;
  const [streaming, setStreaming] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState(null);
  const callbacksRef = React.useRef({});
  callbacksRef.current = {
    onPreviewStarted: props && props.onPreviewStarted,
    onPreviewStopped: props && props.onPreviewStopped,
    onStarted: props && props.onStarted,
    onStopped: props && props.onStopped,
    onError: props && props.onError,
  };

  React.useEffect(() => {
    if (!isActive) return undefined;
    let live = true;
    let timer = null;
    let previewRunning = false;

    const fireStarted = () => {
      if (previewRunning) return;
      previewRunning = true;
      setStreaming(true);
      setErrorMessage(null);
      const cb = callbacksRef.current;
      logCamera("preview started (camera:live)");
      if (cb.onPreviewStarted) cb.onPreviewStarted();
      if (cb.onStarted) cb.onStarted();
    };
    const fireStopped = () => {
      if (!previewRunning) return;
      previewRunning = false;
      setStreaming(false);
      const cb = callbacksRef.current;
      logCamera("preview stopped");
      if (cb.onPreviewStopped) cb.onPreviewStopped();
      if (cb.onStopped) cb.onStopped();
    };
    const fireError = (err) => {
      const error = err instanceof Error ? err : new Error(String(err));
      setStreaming(false);
      setErrorMessage(error.message || "Camera unavailable.");
      const cb = callbacksRef.current.onError;
      if (cb) cb(error);
    };

    const heartbeat = () => {
      timer = setTimeout(() => {
        if (!live) return;
        SevynCamera.streamStatus()
          .then((status) => {
            if (!live) return;
            if (!status.streaming) {
              // Lease lapsed / daemon restarted: try to restart
              // the stream instead of going terminally black.
              logCamera("stream lost; restarting");
              fireStopped();
              startWithRetry(1);
              return;
            }
            heartbeat();
          })
          .catch((err) => {
            logCamera(
              "stream status failed: " + (err && err.message ? err.message : String(err)),
            );
            if (live) heartbeat();
          });
      }, 2000);
    };

    const startWithRetry = (attempt) => {
      SevynCamera.streamStart({ width: 1280, height: 720 })
        .then((status) => {
          if (!live) {
            SevynCamera.streamStop().catch(() => {});
            return;
          }
          if (status.streaming) {
            // Fabric probe: the host paints exactly this source;
            // anything else means preview would stay black.
            if (SevynCamera.liveSource() !== "camera:live")
              logCamera("unexpected live source: " + SevynCamera.liveSource());
            fireStarted();
            heartbeat();
          } else if (attempt < 3) {
            logCamera("stream start attempt " + attempt + ": not streaming, retrying");
            timer = setTimeout(() => live && startWithRetry(attempt + 1), 500 * attempt);
          } else {
            fireError(new Error("No camera available on this device."));
          }
        })
        .catch((err) => {
          if (!live) return;
          logCamera(
            "stream start attempt " +
              attempt +
              " failed: " +
              (err && err.message ? err.message : String(err)),
          );
          if (attempt < 3) {
            timer = setTimeout(() => live && startWithRetry(attempt + 1), 500 * attempt);
          } else {
            fireError(err);
          }
        });
    };

    startWithRetry(1);
    return () => {
      live = false;
      if (timer !== null) clearTimeout(timer);
      fireStopped();
      setStreaming(false);
      SevynCamera.streamStop().catch(() => {});
    };
  }, [isActive]);

  const resizeMode = props && props.resizeMode === "contain" ? "contain" : "cover";
  const placeholderText = !isActive
    ? "Camera paused."
    : errorMessage
      ? "Camera unavailable: " + errorMessage
      : "Starting camera…";
  return React.createElement(
    View,
    {
      style: [{ backgroundColor: "#000000", overflow: "hidden" }, props && props.style],
      testID: props && props.testID,
      onLayout: props && props.onLayout,
    },
    streaming
      ? React.createElement(Image, {
          source: { uri: SevynCamera.liveSource() },
          resizeMode,
          style: { position: "absolute", left: 0, top: 0, right: 0, bottom: 0 },
        })
      : React.createElement(
          View,
          {
            style: {
              position: "absolute",
              left: 0,
              top: 0,
              right: 0,
              bottom: 0,
              backgroundColor: "#000000",
              alignItems: "center",
              justifyContent: "center",
              paddingHorizontal: 24,
            },
          },
          React.createElement(
            Text,
            {
              style: {
                color: "#ffffff",
                fontSize: 15,
                lineHeight: 21,
                textAlign: "center",
              },
            },
            placeholderText,
          ),
        ),
    props && props.children,
  );
}

module.exports = {
  Camera,
  VisionCamera,
  CommonResolutions,
  usePhotoOutput,
  useVideoOutput,
  useCameraDevice,
  useCameraDevices,
  useCameraPermission,
  useMicrophonePermission,
  useCameraFormat: (device) =>
    device && device.formats && device.formats.length ? device.formats[0] : null,
  useFrameProcessor: () => null,
  useSkiaFrameProcessor: () => null,
  runAtTargetFps: (fps, fn) => fn,
};
Object.defineProperty(module.exports, "__esModule", { value: true });
