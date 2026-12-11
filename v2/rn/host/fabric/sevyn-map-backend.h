// Sevyn Maps S2 — platform backend + SHM frame.
//
// The SevynOS-side MapLibre platform backend: one backend object owns
// one MapLibre Map rendering in its own surfaceless EGL context (the
// S0 spike proved this shape; the default EGL display fails headless,
// so the backend selects the surfaceless platform explicitly before
// the frontend is created). Each rendered frame is read back and
// published into a /sevyn-map-<id> SHM segment in the camera/video
// frame layout (v2/map/map-frame.h) — the live-video pattern. S3
// (Fabric MapView) will own backends per component tag and S4
// (presenter/painter) will paint the segment; neither exists yet, so
// this backend is driven directly by its unit test today.
//
// Threading: a backend is single-threaded. MapLibre's RunLoop lives
// on the constructing thread and renderFrame() pumps it until the
// map reports a full render (or the timeout expires). S3 must keep
// each backend on one thread (the host tick) — the SHM segment is
// the only cross-thread surface, and it is seqlock-guarded.
//
// Style: the style URL is a config value, not a constant (the tile
// decision: OpenFreeMap Liberty, attribution
// "© OpenStreetMap contributors" on every map — the attribution is
// app chrome, rendered by the S6 app over the map surface, not baked
// into these pixels).
#pragma once

#include <cstdint>
#include <memory>
#include <string>

namespace sevyn::fabric {

struct SevynMapBackendOptions {
  // SHM segment id: /sevyn-map-<id>, 1..MAP_MAX_MAPS.
  int id = 1;
  // Frame size in device pixels (<= MAP_FRAME_MAX_W/H).
  int width = 800;
  int height = 600;
  float pixelRatio = 1.0f;
  // Style URL (config, e.g. OpenFreeMap Liberty). Required.
  std::string styleUrl;
  // Tile-cache SQLite path ("" = in-memory/no cache file).
  std::string cachePath;
  std::string assetPath = ".";
  // Initial camera.
  double latitude = 17.997;
  double longitude = -76.797;
  double zoom = 14.0;
  double bearing = 0.0;
  double pitch = 0.0;
};

class SevynMapBackend {
 public:
  explicit SevynMapBackend(SevynMapBackendOptions options);
  ~SevynMapBackend();
  SevynMapBackend(const SevynMapBackend&) = delete;
  SevynMapBackend& operator=(const SevynMapBackend&) = delete;

  // Create the SHM segment, the EGL frontend and the Map, and load
  // the style. Returns false with `error` set on failure; the
  // backend is unusable after a failed start.
  bool start(std::string* error);

  // Pump the run loop until MapLibre reports a full render, then
  // publish the frame into SHM (seqlock odd -> pixels -> even).
  // Returns false with `error` set on load failure or timeout; no
  // partial frame is published.
  bool renderFrame(int timeoutMs, std::string* error);

  // Move the camera; the next renderFrame() publishes the new view.
  void setCamera(double latitude, double longitude, double zoom,
                 double bearing, double pitch);

  const std::string& shmName() const;
  // Frames published so far (0 before the first renderFrame()).
  uint64_t frameNo() const;

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

} // namespace sevyn::fabric
