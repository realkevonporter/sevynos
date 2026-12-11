// Sevyn Maps S3 — Fabric MapView host component (see sevyn-map-view.cc).
//
// The SevynOS custom Fabric component for the native map, built the
// W6 TextInput way (sevyn-text-input.h is the pattern): a SevynOS
// descriptor registered in makeRegistry, props parsed SevynOS-side,
// host-side sessions owning the native object per component tag, and
// a mount branch emitting a DrawOp. No vendored code is edited; the
// component is a ConcreteViewShadowNode (a View-like leaf: Yoga
// layout, BaseViewProps style surface) with SevynOS props and a
// SevynOS event emitter on top.
//
// Component name: "SevynMapView" — the JS uiViewClassName and the
// registry name are the same string (componentNameByReactViewName
// only rewrites Meta's own names; a custom name passes through).
// The JS side (S5 wrapper; the S3 probe today) registers the view
// config through NativeComponentRegistry.get("SevynMapView", ...)
// with validAttributes for the props below and directEventTypes for
// the events below.
//
// Sessions: Fabric's shadow tree is immutable and JS-owned; the
// native map lives in the host, exactly as a TextInput's edited
// text does. SevynMapSessions is that store: one entry per mounted
// MapView tag, owning a SevynMapBackend (S2) and its frame id
// (1..MAP_MAX_MAPS, /sevyn-map-<id>). The mount syncs a session
// from props on each Create/Update (camera/style/size), drops it on
// Delete, and emits a MapFrame DrawOp naming the SHM segment; the
// painter/presenter read the segment at paint time (S4 — until
// then the op is emitted and logged but not yet painted, the same
// staged shape LiveVideoImage had before its painter landed).
//
// Threading (S2 constraint): a backend is single-threaded and its
// RunLoop lives on the constructing thread. Sessions are created,
// rendered and destroyed only on the host's JS thread (mount apply,
// command dispatch) — the same thread every other Fabric caller
// runs on. The SHM segment is the only cross-thread surface and is
// seqlock-guarded. Rendering is synchronous in S3 (a static map:
// render on mount/camera change, publish, present); S4 extends the
// maybeRepaintLiveImage pattern for continuous frames, and S5 owns
// the gesture stream. Never set EGL_PLATFORM process-wide: the
// backend selects surfaceless per pump and restores (S2).
//
// Style: styleUrl is a config prop, not a host constant (the tile
// decision: OpenFreeMap Liberty; attribution
// "© OpenStreetMap contributors" is app chrome rendered by the S6
// app over the map, not baked into pixels). An empty styleUrl
// mounts no backend — the session exists, no frame is published,
// onMapLoaded never fires, and the log says why.
#pragma once

#include <cstdint>
#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

#include <react/renderer/components/view/ConcreteViewShadowNode.h>
#include <react/renderer/components/view/ViewEventEmitter.h>
#include <react/renderer/components/view/ViewProps.h>
#include <react/renderer/core/ConcreteComponentDescriptor.h>
#include <react/renderer/core/PropsParserContext.h>
#include <react/renderer/core/RawProps.h>
#include <react/renderer/core/RawValue.h>
#include <react/renderer/core/StateData.h>

#include "sevyn-map-backend.h"

namespace sevyn::fabric {

// The component name: JS uiViewClassName == registry name.
extern const char SevynMapViewComponentName[];

// A map camera: centre + zoom/bearing/pitch (MapLibre semantics:
// zoom is the tile zoom level, bearing degrees clockwise from
// north, pitch degrees from vertical).
struct SevynMapCamera {
  double latitude = 17.997;   // Kingston (the S0/S2 proof camera)
  double longitude = -76.797;
  double zoom = 14.0;
  double bearing = 0.0;
  double pitch = 0.0;

  bool operator==(const SevynMapCamera& other) const {
    return latitude == other.latitude && longitude == other.longitude &&
        zoom == other.zoom && bearing == other.bearing &&
        pitch == other.pitch;
  }
  bool operator!=(const SevynMapCamera& other) const {
    return !(*this == other);
  }
};

// Props for a SevynOS MapView: Meta's ViewProps (style, layout,
// background, border radius, pointer events, ...) plus the map
// props. Parsed here the TextInput way (convertRawProp in the
// constructor, a setProp chaining to the parent for the
// iterator-setter path).
class SevynMapProps final : public facebook::react::ViewProps {
 public:
  SevynMapProps() = default;
  SevynMapProps(
      const facebook::react::PropsParserContext& context,
      const SevynMapProps& sourceProps,
      const facebook::react::RawProps& rawProps);

  // RN 0.88.1's Props::setProp is NON-virtual; this declares its
  // own (no `override`) so the iterator-setter path reaches the
  // map props. The body chains to ViewProps::setProp first.
  void setProp(
      const facebook::react::PropsParserContext& context,
      facebook::react::RawPropsPropNameHash hash,
      const char* propName,
      const facebook::react::RawValue& value);

  // Style URL (config, e.g. OpenFreeMap Liberty). Empty = no map.
  std::string styleUrl;
  // Initial / controlled camera, as flat props (the S5 JS wrapper
  // groups them; Fabric props stay flat). A props change moves the
  // native camera and re-renders (the controlled-input sync,
  // map-shaped); the setCamera command moves it without a props
  // round-trip.
  double latitude = 17.997;
  double longitude = -76.797;
  double zoom = 14.0;
  double bearing = 0.0;
  double pitch = 0.0;

  SevynMapCamera camera() const {
    return SevynMapCamera{latitude, longitude, zoom, bearing, pitch};
  }
};

// Events for a SevynOS MapView. Direct events (no bubbling):
//   onMapLoaded    — first frame published into SHM.
//   onRegionChange — a camera move (props or setCamera command)
//                    rendered; payload is the new camera.
//   onPress        — a tap on the map; payload is the tapped
//                    coordinate. Defined in S3, fired by S5's
//                    host-side gesture ownership (the map owns its
//                    pointer stream, like TextInput sessions own
//                    editing) — nothing fires it yet.
class SevynMapEventEmitter final
    : public facebook::react::ViewEventEmitter {
 public:
  using facebook::react::ViewEventEmitter::ViewEventEmitter;

  void onMapLoaded(const SevynMapCamera& camera) const;
  void onRegionChange(const SevynMapCamera& camera) const;
  void onPress(double latitude, double longitude, double x, double y) const;
};

// The SevynOS MapView shadow node: a View-like leaf (Yoga layout,
// FormsView/FormsStackingContext traits from ConcreteViewShadowNode)
// with the map props/emitter. No shadow state — the native map is
// host-side session state, not shadow-tree state.
class SevynMapShadowNode final
    : public facebook::react::ConcreteViewShadowNode<
          SevynMapViewComponentName,
          SevynMapProps,
          SevynMapEventEmitter,
          facebook::react::StateData> {
 public:
  using ConcreteViewShadowNode::ConcreteViewShadowNode;
};

using SevynMapComponentDescriptor =
    facebook::react::ConcreteComponentDescriptor<SevynMapShadowNode>;

// One mounted map's native state (the "native view").
struct SevynMapSession {
  // Frame id 1..MAP_MAX_MAPS (0 = no frame allocated: every id was
  // in use, or the view has no size/style yet). The SHM segment is
  // /sevyn-map-<frameId> while backend != nullptr.
  int frameId = 0;
  std::string shmName;
  int width = 0;
  int height = 0;
  std::string styleUrl;
  // The LIVE camera: gestures and commands move it; props only
  // move it when the controlled prop value itself changes (see
  // lastPropsCamera) — a re-render with unchanged props must never
  // snap a gestured map back.
  SevynMapCamera camera;
  SevynMapCamera lastPropsCamera;
  bool hasPropsCamera = false;
  // True once a frame has been published (onMapLoaded fired).
  bool loaded = false;
  // S5 tick rendering: a gesture/command marks the session dirty;
  // the host tick renders it (coalescing a burst of pointer moves
  // into one frame) and fires onRegionChange when regionDirty.
  bool dirty = false;
  bool regionDirty = false;
  std::vector<SevynMapMarker> markers;
  // S6 route polyline, same keep-across-recreate discipline.
  std::vector<SevynMapRoutePoint> route;
  uint32_t routeColor = 0;
  float routeWidth = 6.0f;
  // The node's emitter, refreshed on every props sync so gesture
  // and tick events fire on the current node.
  std::shared_ptr<const SevynMapEventEmitter> emitter;
  std::unique_ptr<SevynMapBackend> backend;

  SevynMapSession();
  ~SevynMapSession();
  SevynMapSession(const SevynMapSession&) = delete;
  SevynMapSession& operator=(const SevynMapSession&) = delete;
};

// The host-side map store, shared by the mount (syncs sessions from
// props on Create/Update, drops them on Delete, reads the frame id
// to emit the MapFrame op) and the runtime (the setCamera command).
// Single-threaded by construction: every caller runs on the host's
// JS thread, like the rest of Fabric — which is also the thread
// each backend's RunLoop lives on (the S2 constraint).
class SevynMapSessions {
 public:
  SevynMapSessions() = default;
  SevynMapSessions(const SevynMapSessions&) = delete;
  SevynMapSessions& operator=(const SevynMapSessions&) = delete;

  // The session for `tag`, or nullptr when no MapView with that tag
  // is mounted.
  const SevynMapSession* sessionFor(facebook::react::Tag tag) const;

  // Mount Create/Update sync: ensure the session for `tag` matches
  // `props` at `width`x`height` device pixels — allocate a frame id
  // and start the backend on first sized mount, recreate it on a
  // style/size change, move the camera on a camera change — and
  // render synchronously when anything changed. Fires onMapLoaded
  // on the first published frame and onRegionChange on later
  // camera renders, through `emitter` (may be null). A zero size
  // or empty styleUrl keeps the session backend-less (no frame).
  void syncFromProps(
      facebook::react::Tag tag,
      const SevynMapProps& props,
      int width,
      int height,
      const std::shared_ptr<const SevynMapEventEmitter>& emitter);

  // The setCamera command: move `tag`'s camera and re-render.
  // False when no session/backend exists for the tag.
  bool setCamera(
      facebook::react::Tag tag,
      const SevynMapCamera& camera,
      const std::shared_ptr<const SevynMapEventEmitter>& emitter);

  // The setMarkers command / TurboModule call: replace `tag`'s
  // marker set and re-render. False when no session exists (the
  // set is still kept when the backend has not started yet, so a
  // markers-before-load app still gets its pins).
  bool setMarkers(
      facebook::react::Tag tag,
      std::vector<SevynMapMarker> markers,
      const std::shared_ptr<const SevynMapEventEmitter>& emitter);

  // The setRoute command / TurboModule call: replace `tag`'s
  // route polyline and re-render (fewer than 2 points clears it).
  // Same keep-before-load discipline as setMarkers.
  bool setRoute(
      facebook::react::Tag tag,
      std::vector<SevynMapRoutePoint> points,
      uint32_t color,
      float width,
      const std::shared_ptr<const SevynMapEventEmitter>& emitter);

  // --- S5 host-side gesture ownership ----------------------------
  // The runtime feeds the map tag's pointer stream here (the map
  // owns its gestures, like a TextInput session owns editing).
  // Each transform moves the live camera immediately, marks the
  // session dirty for the tick render, and arms onRegionChange.
  // Coordinates are map-local pixels. False when no backend.
  bool gesturePan(facebook::react::Tag tag, double dx, double dy);
  bool gestureZoom(
      facebook::react::Tag tag, double scale, double anchorX, double anchorY);
  bool gestureRotate(
      facebook::react::Tag tag, double prevX, double prevY, double x, double y);
  bool gesturePitch(facebook::react::Tag tag, double deltaDegrees);
  // A tap at map-local (x, y): converts to a coordinate and fires
  // onPress. False when no backend.
  bool pressAt(facebook::react::Tag tag, double x, double y);

  // Live camera / coordinate conversion for the TurboModule.
  bool cameraFor(facebook::react::Tag tag, SevynMapCamera* camera) const;
  bool coordinateForPoint(
      facebook::react::Tag tag, double x, double y, double* latitude,
      double* longitude) const;
  bool pointForCoordinate(
      facebook::react::Tag tag, double latitude, double longitude, double* x,
      double* y) const;

  // Render every dirty session (the host tick, next to
  // induceBeat/drainAnimationFrames): one frame per dirty map,
  // onRegionChange fired after a successful gesture frame.
  // Returns true when a frame published (the caller re-presents;
  // S4's seq-advance repaint also picks it up on Wayland).
  bool tick();

  // Drop the session for `tag` (unmount): destroys the backend
  // (unlinking its SHM segment) and frees the frame id.
  void eraseSession(facebook::react::Tag tag);

 private:
  // Render the session's current camera into SHM and log the frame
  // proof line (frame number + distinct colours read back from the
  // segment). Fires onMapLoaded / onRegionChange as appropriate.
  // `cameraMoved` distinguishes a region change from a first load
  // or a resize/style re-render at the same camera.
  // Returns true when a frame published. `gestureFrame` renders
  // with the short tick budget and skips the distinct-colour
  // readback (a per-frame full-frame scan is proof machinery, not
  // gesture machinery).
  bool renderSession(
      facebook::react::Tag tag,
      SevynMapSession& session,
      bool cameraMoved,
      const std::shared_ptr<const SevynMapEventEmitter>& emitter,
      bool gestureFrame = false);

  std::unordered_map<facebook::react::Tag, SevynMapSession> sessions_;
};

// Component-name check shared by the runtime and the mount.
bool isMapViewComponentName(facebook::react::ComponentName name);

} // namespace sevyn::fabric
