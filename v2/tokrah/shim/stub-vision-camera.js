// SevynOS M6 — `react-native-vision-camera` stub. There is no camera
// adapter on the SevynOS host yet (M6 scope: the bring-up, not media
// capture), so permissions report granted and the preview renders a
// static view. The go-live screen can therefore reach its Start button;
// the actual camera frames are out of scope for M6.
"use strict";
const React = require("react");

// Fabric (Tokrah launch, throw #10): render the vendored component,
// not a raw host string — the Fabric view-config registry only
// knows RCTView/RCTText/... (registered by the vendored
// NativeComponents), so createElement("View") throws "View config
// getter callback for component `View` must be a function".
// Bare "react-native" resolves per-mode (vendored 0.88.1 in Fabric,
// the shim in reconciler mode), so this stays correct in both.
const { View } = require("react-native");

const granted = {
  hasPermission: true,
  canRequestPermission: true,
  requestPermission: () => Promise.resolve(true),
};

function Camera(props) {
  return React.createElement(View, props, props && props.children);
}

// Permission statics Tokrah's cohost-accept flow reads
// (requestCohostMediaPermissions.native.ts). The missing
// VisionCamera export threw a TypeError on cohost accept
// (finish-line, 2026-12-10). Statuses use vision-camera's
// "authorized" vocabulary, matching the granted hooks above.
const VisionCamera = {
  cameraPermissionStatus: "authorized",
  microphonePermissionStatus: "authorized",
  requestCameraPermission: () => Promise.resolve(true),
  requestMicrophonePermission: () => Promise.resolve(true),
};

// Output hooks + resolution presets VisionCameraCapture imports;
// missing exports would throw the same undefined-is-not-a-function
// class of error when the camera step is reached. Inert outputs
// until the camera path lands.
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

module.exports = {
  Camera,
  VisionCamera,
  CommonResolutions,
  usePhotoOutput: () => ({
    capturePhoto: () =>
      Promise.reject(new Error("Camera is not available on SevynOS yet.")),
  }),
  useVideoOutput: () => ({
    startRecording: () =>
      Promise.reject(new Error("Camera is not available on SevynOS yet.")),
    stopRecording: () => Promise.resolve(),
  }),
  useCameraDevice: () => ({ id: "sevyn-stub-camera", position: "front" }),
  useCameraPermission: () => granted,
  useMicrophonePermission: () => granted,
  useCameraFormat: () => null,
  useFrameProcessor: () => null,
  useSkiaFrameProcessor: () => null,
  runAtTargetFps: (fps, fn) => fn,
  useCameraDevices: () => [],
};
Object.defineProperty(module.exports, "__esModule", { value: true });
