// SevynOS v2 — the Camera system app.
//
// Thin UI over camd, the native V4L2 daemon (PR 1), through
// `sevyn camera` (cli.exec permission). No Chromium anywhere in
// this path: the preview is a PNG camd writes, the shutter is a
// real JPEG straight from the sensor, and the gallery reads the
// same /data/photos store Photos counts (App.tsx countPhotos()).
//
//   camera view  — live preview: the app starts camd's stream
//                  (`sevyn camera stream start`) and renders one
//                  live image; the host paints the current frame
//                  from camd's shared-memory framebuffer and
//                  re-presents on every new frame (~30 fps), so no
//                  per-frame re-render or PNG round-trip. A 2 s
//                  status poll renews the stream's 5 s lease (and
//                  restarts the stream if it died). If the stream
//                  cannot start, the app falls back to polling
//                  `sevyn camera preview` once a second (the old
//                  path — the shell has no push channel for frames,
//                  so the fallback polls; the interval is created
//                  in useEffect and cleared on unmount/view change).
//                  Shutter saves to /data/photos.
//   gallery      — the photos in /data/photos, newest first.
//   viewer       — one photo full-size (`sevyn camera decode`
//                  renders the JPEG to a PNG the shell can draw).
//
// First use: the bundle manifest declares the `camera`
// permission, and the app itself asks once more on first launch —
// an Allow screen whose grant is recorded as
// /data/camera/.consent (the same persist-via-files precedent as
// Notes). Declining still leaves the gallery usable. There is no
// delete here: `sevyn files` has no delete verb (follow-up with
// the File Explorer delete path).
//
// Reads happen synchronously on mount (the established v2/apps
// pattern — Files/Notes/Comms all read in useState initializers);
// the preview poll and the shutter/decode are async (a frame grab
// can take ~a second on first stream start, and a sync exec would
// freeze the UI — the M9 wifi precedent).

import * as React from "react";
import { View, Text, Image, Pressable, ScrollView } from "./host";
import { runCli, runCliAsync } from "./cli";
import { resolveAccent, stateStyle, typeStyle, useTheme } from "./theme";
import {
  getSurfaceSizeSnapshot,
  subscribeSurfaceSize,
} from "../../rn/renderer/sevyn-renderer";

const PHOTOS_DIR = "/data/photos";
const CAMERA_DIR = "/data/camera";
const CONSENT_FILE = ".consent";
const PREVIEW_POLL_MS = 1000;
const STREAM_RENEW_MS = 2000;

type Photo = { name: string; path: string };
type ViewMode = "camera" | "gallery" | "viewer";
type CamStatus = {
  available: boolean;
  device: string | null;
  message: string;
};

function parseJson(out: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(out);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
    return null;
  } catch {
    return null;
  }
}

function isImageName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith(".png") ||
    lower.endsWith(".jpg") ||
    lower.endsWith(".jpeg") ||
    lower.endsWith(".webp")
  );
}

function readStatus(): CamStatus {
  let code: number;
  let out: string;
  try {
    ({ code, out } = runCli("sevyn camera status"));
  } catch (e) {
    // A throw here used to blank the whole window: the reconciler
    // swallows a first-render throw and mounts an empty tree (the
    // GF65 blank Camera — the poll never ran because mount never
    // finished). Degrade to the honest no-camera state instead, and
    // log the throw so the host log names it.
    Sevyn.log(
      "CAMERA status read failed: " + (e instanceof Error ? e.message : String(e)),
    );
    return {
      available: false,
      device: null,
      message: "Could not reach the camera daemon.",
    };
  }
  if (code !== 0)
    return {
      available: false,
      device: null,
      message: out.trim() || "Could not reach the camera daemon.",
    };
  const data = parseJson(out);
  if (data === null)
    return {
      available: false,
      device: null,
      message: "Camera daemon sent an invalid reply.",
    };
  if (data["ok"] === false)
    return {
      available: false,
      device: null,
      message:
        typeof data["error"] === "string"
          ? data["error"]
          : "Camera daemon rejected the command.",
    };
  return {
    available: data["available"] === true,
    device: typeof data["device"] === "string" ? data["device"] : null,
    message:
      data["available"] === true
        ? ""
        : "No usable Video4Linux capture device was detected.",
  };
}

function readPhotos(): Photo[] {
  let code: number;
  let out: string;
  try {
    ({ code, out } = runCli("sevyn files list " + PHOTOS_DIR));
  } catch (e) {
    // See readStatus: a throw at mount used to blank the window.
    // An empty gallery is the safe degradation — the app still paints.
    Sevyn.log(
      "CAMERA photos read failed: " + (e instanceof Error ? e.message : String(e)),
    );
    return [];
  }
  if (code !== 0) return [];
  const photos: Photo[] = [];
  for (const line of out.split("\n")) {
    if (!line.startsWith("f ")) continue;
    const name = line.slice(2);
    if (isImageName(name)) photos.push({ name, path: PHOTOS_DIR + "/" + name });
  }
  // `sevyn files list` prints in directory order; newest first is
  // what a gallery wants — camera-*.jpg names carry a millisecond
  // timestamp, so a reverse sort is newest first.
  photos.sort((a, b) => (a.name < b.name ? 1 : -1));
  return photos;
}

function readConsent(): boolean {
  let code: number;
  let out: string;
  try {
    ({ code, out } = runCli("sevyn files list " + CAMERA_DIR));
  } catch (e) {
    // See readStatus: a throw at mount used to blank the window.
    // No consent is the safe degradation — the app shows the Allow
    // screen instead of nothing.
    Sevyn.log(
      "CAMERA consent read failed: " + (e instanceof Error ? e.message : String(e)),
    );
    return false;
  }
  if (code !== 0) return false;
  for (const line of out.split("\n")) {
    if (line === "f " + CONSENT_FILE) return true;
  }
  return false;
}

export function Camera(): React.ReactElement {
  // P2 facelift: the palette + the user's accent (the primary button
  // is the accent fill, not the app's registry colour).
  const { mode, colors, accent, accentFill } = useTheme();
  const permitted = Sevyn.hasPermission("camera");
  // The live stream and the viewer fill the window edge to edge, so
  // the box follows the live surface size (the Files.tsx
  // useSyncExternalStore pattern) — a resize re-renders it instead
  // of leaving the old box behind.
  const surfaceSize = React.useSyncExternalStore(
    subscribeSurfaceSize,
    getSurfaceSizeSnapshot,
  );
  const [consent, setConsent] = React.useState<boolean>(() => readConsent());
  const [status, setStatus] = React.useState<CamStatus>(() => readStatus());
  const [photos, setPhotos] = React.useState<Photo[]>(() => readPhotos());
  const [view, setView] = React.useState<ViewMode>("camera");
  const [previewPng, setPreviewPng] = React.useState<string | null>(null);
  const [liveMode, setLiveMode] = React.useState<boolean>(false);
  const [previewError, setPreviewError] = React.useState<string>("");
  const [capturing, setCapturing] = React.useState<boolean>(false);
  const [saved, setSaved] = React.useState<string>("");
  const [selected, setSelected] = React.useState<Photo | null>(null);
  const [viewerPng, setViewerPng] = React.useState<string | null>(null);
  const [viewerState, setViewerState] = React.useState<string>("");
  const pollRef = React.useRef<boolean>(false);

  async function fetchPreview(): Promise<void> {
    if (pollRef.current) return;
    pollRef.current = true;
    try {
      const { code, out } = await runCliAsync("sevyn camera preview");
      if (code !== 0) {
        setPreviewError(out.trim() || "Preview failed.");
        return;
      }
      const data = parseJson(out);
      if (data === null || data["ok"] !== true) {
        setPreviewError("Preview failed.");
        return;
      }
      if (data["available"] !== true) {
        setPreviewError("No camera available.");
        return;
      }
      if (typeof data["png"] === "string") {
        setPreviewPng(data["png"]);
        setPreviewError("");
      }
    } finally {
      pollRef.current = false;
    }
  }

  // Live preview while the camera view is up. First choice is
  // camd's stream: the app renders one live image and the host
  // re-presents on every new frame (~30 fps). If the stream cannot
  // start, the app falls back to polling `sevyn camera preview`
  // once a second. Both paths use a self-rescheduling setTimeout,
  // not setInterval: the host installs setTimeout / clearTimeout
  // only — there is no setInterval in the app's runtime. The
  // timers are cleared on unmount/view change, and the stream is
  // stopped there too.
  React.useEffect(() => {
    if (view !== "camera" || !consent || !permitted || !status.available)
      return undefined;
    let stopped = false;
    let streamOn = false;
    let renewFails = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let renewTimer: ReturnType<typeof setTimeout> | undefined;
    // Fallback poll: one PNG frame a second (see fetchPreview).
    const tick = (): void => {
      if (stopped || streamOn) return;
      void fetchPreview();
      if (!stopped && !streamOn) timer = setTimeout(tick, PREVIEW_POLL_MS);
    };
    const startPoll = (): void => {
      if (stopped || streamOn) return;
      setLiveMode(false);
      void fetchPreview();
      timer = setTimeout(tick, PREVIEW_POLL_MS);
    };
    const startStream = async (): Promise<void> => {
      try {
        const { code, out } = await runCliAsync("sevyn camera stream start");
        if (stopped) {
          // The view changed while starting: stop the stream we
          // just started so it does not outlive the view (the
          // lease would stop it in 5 s, but do not rely on that).
          if (code === 0) {
            const data = parseJson(out);
            if (data !== null && data["streaming"] === true)
              void runCliAsync("sevyn camera stream stop");
          }
          return;
        }
        const data = code === 0 ? parseJson(out) : null;
        if (data !== null && data["streaming"] === true) {
          streamOn = true;
          renewFails = 0;
          setLiveMode(true);
          setPreviewError("");
          renewTimer = setTimeout(renew, STREAM_RENEW_MS);
          return;
        }
      } catch {
        // A throw starting the stream falls through to the poll.
      }
      startPoll();
    };
    // Lease renewal: a status poll every 2 s keeps the stream's
    // 5 s lease alive. If the stream died (lease expired, camd
    // restarted), restart it; if the restart fails, fall back to
    // the PNG poll instead of showing a frozen frame. One missed
    // beat is survivable (the lease is 5 s, the beat is 2 s), so
    // the stream is only restarted after two consecutive failures.
    const renew = (): void => {
      if (stopped || !streamOn) return;
      void (async () => {
        let alive = false;
        try {
          const { code, out } = await runCliAsync("sevyn camera stream status");
          const data = code === 0 ? parseJson(out) : null;
          alive = data !== null && data["streaming"] === true;
        } catch {
          alive = false;
        }
        if (stopped || !streamOn) return;
        if (alive) {
          renewFails = 0;
          renewTimer = setTimeout(renew, STREAM_RENEW_MS);
          return;
        }
        renewFails++;
        if (renewFails < 2) {
          renewTimer = setTimeout(renew, STREAM_RENEW_MS);
          return;
        }
        streamOn = false;
        setLiveMode(false);
        void startStream();
      })();
    };
    void startStream();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      if (renewTimer !== undefined) clearTimeout(renewTimer);
      if (streamOn) {
        void runCliAsync("sevyn camera stream stop");
        streamOn = false;
      }
      setLiveMode(false);
    };
    // fetchPreview is stable by construction (no deps); the effect
    // re-runs only when the view/consent/permission/status changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, consent, permitted, status.available]);

  async function capture(): Promise<void> {
    if (capturing || !status.available) return;
    setCapturing(true);
    setSaved("");
    try {
      const name = "camera-" + String(Date.now()) + ".jpg";
      const { code, out } = await runCliAsync(
        "sevyn camera capture " + PHOTOS_DIR + "/" + name,
      );
      if (code !== 0) {
        setPreviewError(out.trim() || "Capture failed.");
        return;
      }
      const data = parseJson(out);
      if (data === null || data["ok"] !== true) {
        setPreviewError("Capture failed.");
        return;
      }
      const path =
        typeof data["path"] === "string" ? data["path"] : PHOTOS_DIR + "/" + name;
      Sevyn.log("CAMERA capture " + path);
      setPhotos(readPhotos());
      setSaved("Saved to Photos");
      // In live mode the stream already shows the next frame; a
      // preview poll here would only spawn a redundant process.
      if (!liveMode) void fetchPreview();
    } finally {
      setCapturing(false);
    }
  }

  async function openViewer(photo: Photo): Promise<void> {
    setSelected(photo);
    setViewerPng(null);
    setViewerState("Loading…");
    setView("viewer");
    const rgba = CAMERA_DIR + "/view-" + String(Date.now()) + ".rgba";
    const { code, out } = await runCliAsync(
      "sevyn camera decode " + photo.path + " " + rgba,
    );
    if (code !== 0) {
      setViewerState(out.trim() || "Could not open this photo.");
      return;
    }
    const data = parseJson(out);
    if (data === null || data["available"] !== true) {
      setViewerState("Could not open this photo.");
      return;
    }
    if (typeof data["png"] === "string") {
      setViewerPng(data["png"]);
      setViewerState("");
      Sevyn.log("CAMERA view " + photo.path);
    } else {
      setViewerState("Could not open this photo.");
    }
  }

  function grantConsent(): void {
    const { code } = runCli(
      "sevyn files write " + CAMERA_DIR + "/" + CONSENT_FILE + " granted",
    );
    if (code === 0) {
      setConsent(true);
      Sevyn.log("CAMERA consent granted");
    }
  }

  function retryStatus(): void {
    const next = readStatus();
    setStatus(next);
    Sevyn.log("CAMERA status available=" + (next.available ? "yes" : "no"));
  }

  function button(
    label: string,
    onPress: () => void,
    opts?: { primary?: boolean; disabled?: boolean },
  ): React.ReactElement {
    return (
      <Pressable
        onPress={opts?.disabled ? undefined : onPress}
        style={{
          backgroundColor: opts?.primary ? accentFill : colors.hover,
          ...(opts?.disabled ? stateStyle(mode, "disabled") : {}),
          borderRadius: 10,
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 10,
          paddingBottom: 10,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text
          style={{
            color: opts?.primary
              ? resolveAccent(accent, mode).onFill
              : colors.textPrimary,
            ...typeStyle("title3"),
            fontWeight: "600",
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  function centeredNote(title: string, body: string): React.ReactElement {
    return (
      <View
        style={{
          flex: 1,
          justifyContent: "center",
          alignItems: "center",
          paddingLeft: 24,
          paddingRight: 24,
        }}
      >
        <Text
          style={{
            ...typeStyle("title2"),
            fontWeight: "bold",
            color: colors.textPrimary,
            textAlign: "center",
          }}
        >
          {title}
        </Text>
        <Text
          style={{
            ...typeStyle("body"),
            color: colors.textSecondary,
            textAlign: "center",
            marginTop: 8,
          }}
        >
          {body}
        </Text>
      </View>
    );
  }

  let body: React.ReactElement;
  if (!permitted) {
    body = (
      <View style={{ flex: 1, backgroundColor: colors.appBody }}>
        {centeredNote(
          "Camera permission is not granted",
          "This app needs the camera permission in its manifest to open the camera.",
        )}
      </View>
    );
  } else if (!consent) {
    body = (
      <View style={{ flex: 1, backgroundColor: colors.appBody }}>
        <View
          style={{
            flex: 1,
            justifyContent: "center",
            paddingLeft: 24,
            paddingRight: 24,
          }}
        >
          <Text
            style={{
              ...typeStyle("title1"),
              fontWeight: "bold",
              color: colors.textPrimary,
            }}
          >
            Allow Camera to use your camera?
          </Text>
          <Text
            style={{ ...typeStyle("body"), color: colors.textSecondary, marginTop: 8 }}
          >
            The preview and the shutter use this device&apos;s camera through the system
            camera service. Photos you take are saved on this device, in Photos.
          </Text>
          <View style={{ flexDirection: "row", marginTop: 20 }}>
            <View style={{ marginRight: 12 }}>
              {button("Allow camera", grantConsent, { primary: true })}
            </View>
            {button("Not now", () => setView("gallery"))}
          </View>
        </View>
      </View>
    );
  } else if (view === "gallery") {
    body = (
      <View style={{ flex: 1, backgroundColor: colors.appBody }}>
        <ScrollView
          style={{ flex: 1, paddingLeft: 16, paddingRight: 16, paddingTop: 12 }}
        >
          {photos.length === 0 ? (
            <Text
              style={{
                ...typeStyle("body"),
                color: colors.textSecondary,
                marginTop: 24,
              }}
            >
              No photos yet. Take one with the camera and it will appear here.
            </Text>
          ) : (
            photos.map((photo) => (
              <Pressable
                key={photo.path}
                onPress={() => {
                  void openViewer(photo);
                }}
                style={{
                  backgroundColor: colors.elevated,
                  borderRadius: 12,
                  paddingLeft: 16,
                  paddingRight: 16,
                  paddingTop: 12,
                  paddingBottom: 12,
                  marginBottom: 8,
                }}
              >
                <Text style={{ ...typeStyle("body"), color: colors.textPrimary }}>
                  {photo.name}
                </Text>
                <Text
                  style={{
                    ...typeStyle("callout"),
                    color: colors.textSecondary,
                    marginTop: 2,
                  }}
                >
                  {photo.path}
                </Text>
              </Pressable>
            ))
          )}
        </ScrollView>
        <View
          style={{
            flexDirection: "row",
            paddingLeft: 16,
            paddingRight: 16,
            paddingTop: 12,
            paddingBottom: 16,
          }}
        >
          {button("Back to camera", () => setView("camera"), { primary: true })}
        </View>
      </View>
    );
  } else if (view === "viewer" && selected !== null) {
    // The decoded photo fills the window edge to edge with
    // cover-fit (the painter crops the source to the window aspect,
    // so the photo keeps its aspect instead of stretching). The
    // name/path and the back button overlay the photo.
    body = (
      <View style={{ flex: 1, backgroundColor: "#000000" }}>
        {viewerState !== "" ? (
          <View
            style={{
              flex: 1,
              justifyContent: "center",
              alignItems: "center",
              paddingLeft: 24,
              paddingRight: 24,
            }}
          >
            <Text style={{ ...typeStyle("body"), color: "#9ca3af", textAlign: "center" }}>
              {viewerState}
            </Text>
          </View>
        ) : viewerPng !== null ? (
          <Image
            source={viewerPng}
            resizeMode="cover"
            style={{
              width: surfaceSize.width,
              height: surfaceSize.height,
            }}
          />
        ) : null}
        {/* Dark pills over the photo — deliberate, not app
            chrome: they stay dark so they read over any photo. */}
        <View
          style={{
            position: "absolute",
            left: 16,
            right: 16,
            top: 12,
            backgroundColor: "#111827",
            borderRadius: 10,
            paddingLeft: 12,
            paddingRight: 12,
            paddingTop: 8,
            paddingBottom: 8,
          }}
        >
          <Text style={{ ...typeStyle("body"), color: "#ffffff", fontWeight: "600" }}>
            {selected.name}
          </Text>
          <Text style={{ ...typeStyle("callout"), color: "#d1d5db", marginTop: 2 }}>
            {selected.path}
          </Text>
        </View>
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            flexDirection: "row",
            justifyContent: "center",
            paddingBottom: 16,
          }}
        >
          {button("Back to photos", () => setView("gallery"), { primary: true })}
        </View>
      </View>
    );
  } else if (!status.available) {
    body = (
      <View style={{ flex: 1, backgroundColor: colors.appBody }}>
        {centeredNote("No camera yet", status.message)}
        <View
          style={{
            flexDirection: "row",
            justifyContent: "center",
            paddingBottom: 24,
          }}
        >
          <View style={{ marginRight: 12 }}>
            {button("Retry", retryStatus, { primary: true })}
          </View>
          {button("View photos", () => setView("gallery"))}
        </View>
      </View>
    );
  } else {
    // The live stream (and the PNG fallback) fills the window edge
    // to edge with cover-fit, and the buttons overlay the stream —
    // like a real camera app. The status text rides in the same
    // overlay, on dark pills so it stays legible over the stream.
    body = (
      <View style={{ flex: 1, backgroundColor: "#000000" }}>
        {liveMode ? (
          <Image
            source="camera:live"
            resizeMode="cover"
            style={{ width: surfaceSize.width, height: surfaceSize.height }}
          />
        ) : previewPng !== null ? (
          <Image
            source={previewPng}
            resizeMode="cover"
            style={{ width: surfaceSize.width, height: surfaceSize.height }}
          />
        ) : (
          <View
            style={{
              width: surfaceSize.width,
              height: surfaceSize.height,
              backgroundColor: "#111827",
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text
              style={{
                ...typeStyle("body"),
                color: "#9ca3af",
                textAlign: "center",
              }}
            >
              {previewError !== "" ? previewError : "Starting preview…"}
            </Text>
          </View>
        )}
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            alignItems: "center",
            paddingBottom: 16,
          }}
        >
          {saved !== "" ? (
            <View
              style={{
                backgroundColor: "#111827",
                borderRadius: 10,
                paddingLeft: 12,
                paddingRight: 12,
                paddingTop: 6,
                paddingBottom: 6,
                marginBottom: 12,
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  color: "#059669",
                  textAlign: "center",
                }}
              >
                {saved}
              </Text>
            </View>
          ) : null}
          {previewError !== "" && previewPng !== null ? (
            <View
              style={{
                backgroundColor: "#111827",
                borderRadius: 10,
                paddingLeft: 12,
                paddingRight: 12,
                paddingTop: 6,
                paddingBottom: 6,
                marginBottom: 12,
              }}
            >
              <Text
                style={{
                  ...typeStyle("body"),
                  color: "#f87171",
                  textAlign: "center",
                }}
              >
                {previewError}
              </Text>
            </View>
          ) : null}
          <View
            style={{
              flexDirection: "row",
              justifyContent: "center",
            }}
          >
            <View style={{ marginRight: 12 }}>
              {button(
                capturing ? "Taking photo…" : "Take photo",
                () => {
                  void capture();
                },
                { primary: true, disabled: capturing },
              )}
            </View>
            {button("Photos (" + String(photos.length) + ")", () => setView("gallery"))}
          </View>
        </View>
      </View>
    );
  }

  return body;
}
