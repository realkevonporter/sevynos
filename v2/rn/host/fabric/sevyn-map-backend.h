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
#include <vector>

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

// One marker pin (S5): a coordinate plus the identity the app
// gave it. Rendered as a GeoJSON circle layer over the style (a
// real style layer, so it pans/zooms/rotates with the map and is
// clipped by the frame like every other layer — not a host-drawn
// overlay that would lag a gesture frame behind).
struct SevynMapMarker {
  std::string id;
  double latitude = 0.0;
  double longitude = 0.0;
  std::string title;
  // Pin colour 0xRRGGBBAA; 0 = the default Sevyn pin red.
  uint32_t color = 0;
};

// One route polyline point (S6 directions).
struct SevynMapRoutePoint {
  double latitude = 0.0;
  double longitude = 0.0;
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

  // --- S5 gesture transforms -------------------------------------
  // Each mutates the MapLibre camera immediately (no animation —
  // the gesture stream IS the animation, one transform per pointer
  // move); the next renderFrame() publishes the result. All are
  // no-ops before start(). Coordinates are map-local device
  // pixels, origin top-left (the frame's own space).

  // Pan by a screen delta: the content follows the pointer, so a
  // drag of (+dx, +dy) moves the camera centre the other way.
  void panBy(double dx, double dy);
  // Zoom by a multiplicative scale around an anchor point (the
  // pinch centre / wheel position stays under the pointer).
  void zoomBy(double scale, double anchorX, double anchorY);
  // Rotate: the bearing follows the pointer's travel from
  // (prevX, prevY) to (x, y) around the map centre (MapLibre's
  // rotateBy, the two-finger twist / modifier-drag shape).
  void rotateBy(double prevX, double prevY, double x, double y);
  // Tilt by a pitch delta in degrees (positive = more tilt),
  // clamped by MapLibre to its pitch range.
  void pitchBy(double deltaDegrees);

  // The live camera, read back from MapLibre (gestures move it
  // without the session naming a target, so the session reads the
  // truth back for onRegionChange). False before start().
  bool camera(double* latitude, double* longitude, double* zoom,
              double* bearing, double* pitch) const;

  // Screen point (map-local px) -> geographic coordinate: the
  // onPress conversion. False before start().
  bool coordinateForPoint(double x, double y, double* latitude,
                          double* longitude) const;
  // Geographic coordinate -> screen point (map-local px): where a
  // marker/coordinate sits in the current frame. False before
  // start().
  bool pointForCoordinate(double latitude, double longitude, double* x,
                          double* y) const;

  // Replace the marker set. Applied to the style on the next
  // renderFrame() once the style has loaded (a style reload
  // re-applies automatically — the set is backend state, not a
  // one-shot style mutation).
  void setMarkers(std::vector<SevynMapMarker> markers);

  // Replace the route polyline (S6 directions): a GeoJSON
  // LineString layer with a white casing under the coloured line,
  // the Apple/Google route shape. Fewer than 2 points clears it.
  // color 0xRRGGBBAA (0 = the default route blue); width in device
  // pixels (<= 0 = 6). Applied like the markers: backend state,
  // re-applied on style reload, pins re-applied above it.
  void setRoute(std::vector<SevynMapRoutePoint> points, uint32_t color,
                float width);

  const std::string& shmName() const;
  // Frames published so far (0 before the first renderFrame()).
  uint64_t frameNo() const;

 private:
  // Push the marker set into the loaded style (see the .cc).
  void applyMarkers();
  // Push the route polyline into the loaded style (see the .cc).
  void applyRoute();

  struct Impl;
  std::unique_ptr<Impl> impl_;
};

} // namespace sevyn::fabric
