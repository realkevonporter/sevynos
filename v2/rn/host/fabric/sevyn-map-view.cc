// Sevyn Maps S3 — Fabric MapView host component (see sevyn-map-view.h).
#include "sevyn-map-view.h"

#include <fcntl.h>
#include <sys/mman.h>
#include <unistd.h>

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <unordered_set>
#include <utility>

#include <jsi/jsi.h>
#include <react/renderer/core/PropsMacros.h>
#include <react/renderer/core/propsConversions.h>

#include "../../../map/map-frame.h"
#include "common.h"

namespace sevyn::fabric {

namespace {

// Synchronous render budget for a mount/camera render. Cold tile
// fetches over the network dominate; the S2 backend test renders
// Kingston in ~20s cold-cache on the shared KVM box. S4's
// continuous-frame path replaces this blocking shape; S3 is a
// static map (render on mount / camera change, then present).
constexpr int kRenderTimeoutMs = 30000;

// Tile-cache path for a frame id. SEVYN_MAP_CACHE_DIR overrides the
// directory (the S6 app will point it at its data dir); the default
// is /tmp, where the S2 test cache also lives.
std::string cachePathFor(int frameId) {
  const char* dir = std::getenv("SEVYN_MAP_CACHE_DIR");
  std::string base = (dir != nullptr && dir[0] != '\0') ? dir : "/tmp";
  return base + "/sevyn-map-" + std::to_string(frameId) + "-cache.sqlite";
}

// Distinct colours in the published SHM frame, read back the way
// the S4 painter will (open the segment, check the magic, walk the
// pixels under the header's dimensions). This is the component-path
// pixel proof in the log: a mounted MapView whose frame carries
// thousands of colours rendered a real map, not a blank. Returns
// -1 when the segment cannot be read or fails validation.
int distinctColorsInFrame(const std::string& shmName) {
  int fd = shm_open(shmName.c_str(), O_RDONLY, 0);
  if (fd < 0)
    return -1;
  void* base = mmap(nullptr, MAP_SHM_SIZE, PROT_READ, MAP_SHARED, fd, 0);
  close(fd);
  if (base == MAP_FAILED)
    return -1;
  const auto* header = static_cast<const cam_frame_header*>(base);
  int colors = -1;
  if (header->magic == MAP_FRAME_MAGIC && header->width > 0 &&
      header->height > 0 && header->width <= MAP_FRAME_MAX_W &&
      header->height <= MAP_FRAME_MAX_H &&
      (header->seq & 1u) == 0) {
    const auto* pixels = static_cast<const uint32_t*>(
        static_cast<const void*>(
            static_cast<const char*>(base) + CAM_FRAME_HEADER_SIZE));
    std::unordered_set<uint32_t> seen;
    const size_t count = (size_t)header->width * (size_t)header->height;
    for (size_t i = 0; i < count; ++i)
      seen.insert(pixels[i]);
    colors = (int)seen.size();
  }
  munmap(base, MAP_SHM_SIZE);
  return colors;
}

facebook::jsi::Value cameraPayload(
    facebook::jsi::Runtime& runtime, const SevynMapCamera& camera) {
  facebook::jsi::Object payload(runtime);
  payload.setProperty(runtime, "latitude", camera.latitude);
  payload.setProperty(runtime, "longitude", camera.longitude);
  payload.setProperty(runtime, "zoom", camera.zoom);
  payload.setProperty(runtime, "bearing", camera.bearing);
  payload.setProperty(runtime, "pitch", camera.pitch);
  return payload;
}

} // namespace

const char SevynMapViewComponentName[] = "SevynMapView";

SevynMapProps::SevynMapProps(
    const facebook::react::PropsParserContext& context,
    const SevynMapProps& sourceProps,
    const facebook::react::RawProps& rawProps)
    : facebook::react::ViewProps(context, sourceProps, rawProps),
      styleUrl(facebook::react::convertRawProp(
          context, rawProps, "styleUrl", sourceProps.styleUrl, std::string{})),
      latitude(facebook::react::convertRawProp(
          context, rawProps, "latitude", sourceProps.latitude, 17.997)),
      longitude(facebook::react::convertRawProp(
          context, rawProps, "longitude", sourceProps.longitude, -76.797)),
      zoom(facebook::react::convertRawProp(
          context, rawProps, "zoom", sourceProps.zoom, 14.0)),
      bearing(facebook::react::convertRawProp(
          context, rawProps, "bearing", sourceProps.bearing, 0.0)),
      pitch(facebook::react::convertRawProp(
          context, rawProps, "pitch", sourceProps.pitch, 0.0)) {}

void SevynMapProps::setProp(
    const facebook::react::PropsParserContext& context,
    facebook::react::RawPropsPropNameHash hash,
    const char* propName,
    const facebook::react::RawValue& value) {
  // The RAW_SET_PROP_SWITCH_CASE macros are written for use inside
  // facebook::react (see sevyn-text-input.cc).
  using facebook::react::RawPropsPropNameHash;
  static auto defaults = SevynMapProps{};
  facebook::react::ViewProps::setProp(context, hash, propName, value);
  switch (hash) {
    RAW_SET_PROP_SWITCH_CASE_BASIC(styleUrl);
    RAW_SET_PROP_SWITCH_CASE_BASIC(latitude);
    RAW_SET_PROP_SWITCH_CASE_BASIC(longitude);
    RAW_SET_PROP_SWITCH_CASE_BASIC(zoom);
    RAW_SET_PROP_SWITCH_CASE_BASIC(bearing);
    RAW_SET_PROP_SWITCH_CASE_BASIC(pitch);
  }
}

void SevynMapEventEmitter::onMapLoaded(const SevynMapCamera& camera) const {
  dispatchEvent(
      "mapLoaded",
      [camera](facebook::jsi::Runtime& runtime) {
        return cameraPayload(runtime, camera);
      });
}

void SevynMapEventEmitter::onRegionChange(
    const SevynMapCamera& camera) const {
  dispatchEvent(
      "regionChange",
      [camera](facebook::jsi::Runtime& runtime) {
        return cameraPayload(runtime, camera);
      });
}

void SevynMapEventEmitter::onPress(
    double latitude, double longitude, double x, double y) const {
  dispatchEvent(
      "press",
      [latitude, longitude, x, y](facebook::jsi::Runtime& runtime) {
        facebook::jsi::Object payload(runtime);
        payload.setProperty(runtime, "latitude", latitude);
        payload.setProperty(runtime, "longitude", longitude);
        payload.setProperty(runtime, "x", x);
        payload.setProperty(runtime, "y", y);
        return facebook::jsi::Value(std::move(payload));
      });
}

SevynMapSession::SevynMapSession() = default;
SevynMapSession::~SevynMapSession() = default;

const SevynMapSession* SevynMapSessions::sessionFor(
    facebook::react::Tag tag) const {
  auto it = sessions_.find(tag);
  return it == sessions_.end() ? nullptr : &it->second;
}

void SevynMapSessions::renderSession(
    facebook::react::Tag tag,
    SevynMapSession& session,
    bool cameraMoved,
    const std::shared_ptr<const SevynMapEventEmitter>& emitter) {
  if (session.backend == nullptr)
    return;
  std::string error;
  if (!session.backend->renderFrame(kRenderTimeoutMs, &error)) {
    logLine(
        "SEVYN_MAP error tag=%d id=%d render failed: %s", (int)tag,
        session.frameId, error.c_str());
    return;
  }
  const bool firstFrame = !session.loaded;
  session.loaded = true;
  logLine(
      "SEVYN_MAP frame tag=%d id=%d frame_no=%llu colors=%d %dx%d "
      "lat=%.5f lng=%.5f zoom=%.2f",
      (int)tag, session.frameId,
      (unsigned long long)session.backend->frameNo(),
      distinctColorsInFrame(session.shmName), session.width, session.height,
      session.camera.latitude, session.camera.longitude, session.camera.zoom);
  if (emitter == nullptr)
    return;
  if (firstFrame) {
    logLine("SEVYN_MAP loaded tag=%d id=%d", (int)tag, session.frameId);
    emitter->onMapLoaded(session.camera);
  } else if (cameraMoved) {
    logLine(
        "SEVYN_MAP region tag=%d id=%d lat=%.5f lng=%.5f zoom=%.2f",
        (int)tag, session.frameId, session.camera.latitude,
        session.camera.longitude, session.camera.zoom);
    emitter->onRegionChange(session.camera);
  }
}

void SevynMapSessions::syncFromProps(
    facebook::react::Tag tag,
    const SevynMapProps& props,
    int width,
    int height,
    const std::shared_ptr<const SevynMapEventEmitter>& emitter) {
  SevynMapSession& session = sessions_[tag];
  const SevynMapCamera camera = props.camera();
  width = std::clamp(width, 0, MAP_FRAME_MAX_W);
  height = std::clamp(height, 0, MAP_FRAME_MAX_H);

  if (width <= 0 || height <= 0 || props.styleUrl.empty()) {
    // Not sized yet (a Create before layout) or no style config:
    // keep the session, publish nothing. A later Update with a
    // frame/style starts the backend.
    if (session.backend == nullptr) {
      session.camera = camera;
      session.styleUrl = props.styleUrl;
    }
    return;
  }

  const bool needsBackend = session.backend == nullptr ||
      session.styleUrl != props.styleUrl || session.width != width ||
      session.height != height;
  if (needsBackend) {
    // (Re)create the backend: first sized mount, a style change, or
    // a resize (the backend's frame size is fixed at start). The
    // frame id is kept across recreates so the MapFrame op's asset
    // is stable; a fresh session takes the lowest free id.
    if (session.frameId == 0) {
      for (int id = 1; id <= MAP_MAX_MAPS; ++id) {
        bool inUse = false;
        for (const auto& [otherTag, other] : sessions_) {
          if (otherTag != tag && other.frameId == id)
            inUse = true;
        }
        if (!inUse) {
          session.frameId = id;
          break;
        }
      }
      if (session.frameId == 0) {
        logLine(
            "SEVYN_MAP error tag=%d no free frame id (max %d maps)", (int)tag,
            MAP_MAX_MAPS);
        return;
      }
    }
    session.backend.reset();
    session.loaded = false;
    session.width = width;
    session.height = height;
    session.styleUrl = props.styleUrl;
    session.camera = camera;
    SevynMapBackendOptions options;
    options.id = session.frameId;
    options.width = width;
    options.height = height;
    options.styleUrl = props.styleUrl;
    options.cachePath = cachePathFor(session.frameId);
    options.latitude = camera.latitude;
    options.longitude = camera.longitude;
    options.zoom = camera.zoom;
    options.bearing = camera.bearing;
    options.pitch = camera.pitch;
    session.backend = std::make_unique<SevynMapBackend>(options);
    session.shmName = session.backend->shmName();
    std::string error;
    if (!session.backend->start(&error)) {
      logLine(
          "SEVYN_MAP error tag=%d id=%d start failed: %s", (int)tag,
          session.frameId, error.c_str());
      session.backend.reset();
      return;
    }
    logLine(
        "SEVYN_MAP mount tag=%d id=%d %dx%d style=%s", (int)tag,
        session.frameId, width, height, props.styleUrl.c_str());
    renderSession(tag, session, /*cameraMoved=*/false, emitter);
    return;
  }

  if (camera != session.camera) {
    session.camera = camera;
    session.backend->setCamera(
        camera.latitude, camera.longitude, camera.zoom, camera.bearing,
        camera.pitch);
    renderSession(tag, session, /*cameraMoved=*/true, emitter);
  }
}

bool SevynMapSessions::setCamera(
    facebook::react::Tag tag,
    const SevynMapCamera& camera,
    const std::shared_ptr<const SevynMapEventEmitter>& emitter) {
  auto it = sessions_.find(tag);
  if (it == sessions_.end() || it->second.backend == nullptr)
    return false;
  SevynMapSession& session = it->second;
  logLine(
      "SEVYN_MAP command setCamera tag=%d id=%d lat=%.5f lng=%.5f zoom=%.2f",
      (int)tag, session.frameId, camera.latitude, camera.longitude,
      camera.zoom);
  session.camera = camera;
  session.backend->setCamera(
      camera.latitude, camera.longitude, camera.zoom, camera.bearing,
      camera.pitch);
  renderSession(tag, session, /*cameraMoved=*/true, emitter);
  return true;
}

void SevynMapSessions::eraseSession(facebook::react::Tag tag) {
  auto it = sessions_.find(tag);
  if (it == sessions_.end())
    return;
  logLine(
      "SEVYN_MAP unmount tag=%d id=%d", (int)tag, it->second.frameId);
  sessions_.erase(it);
}

bool isMapViewComponentName(facebook::react::ComponentName name) {
  if (name == nullptr)
    return false;
  return std::strcmp(name, SevynMapViewComponentName) == 0;
}

} // namespace sevyn::fabric
