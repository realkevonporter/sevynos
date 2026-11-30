// SevynOS v2 M3 — Wayland client (see wayland.h).
#include "wayland.h"

#include <algorithm>
#include <cerrno>
#include <cstdlib>
#include <poll.h>
#include <unistd.h>
#include <cstring>

#include <wayland-client-protocol.h>

#include "xdg-shell-client-protocol.h"
// The generated layer-shell header names get_layer_surface's
// namespace parameter `namespace` — a C++ keyword — so it cannot be
// included in C++ as-is. Rename it for this include only (the name
// occurs only in that one function's signature/body; the comment
// use is untouched by the preprocessor).
#define namespace sevyn_layer_namespace
#include "wlr-layer-shell-unstable-v1-client-protocol.h"
#undef namespace

namespace sevyn {

// Listener tables are function-local statics at their use sites: they
// reference the private static callbacks, so namespace scope cannot
// name them.

Wayland::Wayland(int width, int height, bool fullscreen,
                 const std::string& title, const std::string& appId)
    : width_(width),
      height_(height),
      fullscreen_(fullscreen),
      title_(title),
      appId_(appId) {
  static const wl_registry_listener kRegistryListener = {
      &Wayland::onRegistryGlobal, &Wayland::onRegistryGlobalRemove};
  display_ = wl_display_connect(nullptr);
  if (!display_) {
    logLine("WAYLAND connect failed (WAYLAND_DISPLAY=%s)",
            getenv("WAYLAND_DISPLAY") ? getenv("WAYLAND_DISPLAY") : "(unset)");
    return;
  }
  registry_ = wl_display_get_registry(display_);
  wl_registry_add_listener(registry_, &kRegistryListener, this);
  // First roundtrip binds the globals; a second collects seat
  // capabilities (pointer/keyboard) once the seat is bound.
  if (wl_display_roundtrip(display_) < 0) {
    logLine("WAYLAND roundtrip failed");
    return;
  }
  if (wl_display_roundtrip(display_) < 0) {
    logLine("WAYLAND second roundtrip failed");
    return;
  }
  // The shell needs xdg_wm_base OR (fullscreen + layer-shell): a
  // layer-shell compositor may not advertise xdg_wm_base at all, and
  // the layer path never touches it. App windows always need xdg.
  if (!compositor_ || !shm_ ||
      (!xdgWmBase_ && !(fullscreen_ && layerShell_))) {
    logLine("WAYLAND missing globals (compositor=%d shm=%d xdg=%d layer=%d)",
            compositor_ != nullptr, shm_ != nullptr,
            xdgWmBase_ != nullptr, layerShell_ != nullptr);
    return;
  }
  // M9 fullscreen: the shell paints at the output's preferred
  // (native) mode, not the 1024x768 default — weston.ini no longer
  // pins Virtual-1, so the mode is the panel's native resolution
  // (1920x1080 in QEMU with xres/yres, the GF65 panel on hardware).
  // When no output mode arrived (no wl_output), keep the requested
  // size. App windows keep their --width/--height.
  if (fullscreen_ && outputWidth_ > 0 && outputHeight_ > 0) {
    logLine("WAYLAND output mode %dx%d (requested %dx%d)", outputWidth_,
            outputHeight_, width_, height_);
    width_ = outputWidth_;
    height_ = outputHeight_;
  }
  painters_[0] = std::make_unique<Painter>(width_, height_);
  painters_[1] = std::make_unique<Painter>(width_, height_);
  if (painters_[0]->shmFd() < 0 || painters_[1]->shmFd() < 0) {
    logLine("WAYLAND painter SHM setup failed");
    return;
  }
  createSurface();
  ok_ = true;
}

void Wayland::createSurface() {
  static const xdg_surface_listener kXdgSurfaceListener = {
      &Wayland::onXdgSurfaceConfigure};
  static const xdg_toplevel_listener kXdgToplevelListener = {
      &Wayland::onXdgToplevelConfigure, &Wayland::onXdgToplevelClose};
  static const zwlr_layer_surface_v1_listener kLayerSurfaceListener = {
      &Wayland::onLayerSurfaceConfigure, &Wayland::onLayerSurfaceClosed};
  surface_ = wl_compositor_create_surface(compositor_);
  if (!surface_) {
    logLine("WAYLAND create surface failed");
    return;
  }
  // Layer-shell background (shell only): a Background layer surface
  // is never raisable, so a click on the desktop reaches the shell
  // without covering the app windows. Output null = the output the
  // surface is on (one output in this guest). Exclusive keyboard
  // interactivity: the shell takes keyboard focus on click, like
  // the dock will. Fallback is the fullscreen toplevel below.
  if (fullscreen_ && layerShell_) {
    layerSurface_ = zwlr_layer_shell_v1_get_layer_surface(
        layerShell_, surface_, nullptr,
        ZWLR_LAYER_SHELL_V1_LAYER_BACKGROUND, "sevyn-shell");
    if (layerSurface_) {
      layerMode_ = true;
      zwlr_layer_surface_v1_add_listener(layerSurface_,
                                         &kLayerSurfaceListener, this);
      zwlr_layer_surface_v1_set_size(layerSurface_,
                                     static_cast<uint32_t>(width_),
                                     static_cast<uint32_t>(height_));
      zwlr_layer_surface_v1_set_anchor(
          layerSurface_, ZWLR_LAYER_SURFACE_V1_ANCHOR_TOP |
                             ZWLR_LAYER_SURFACE_V1_ANCHOR_LEFT |
                             ZWLR_LAYER_SURFACE_V1_ANCHOR_RIGHT);
      // Polish surface (b): the shell reserves its 48px top bar, so
      // a maximized window fills the work area below it (the
      // compositor's non_exclusive_zone) instead of covering the bar.
      // Surface (c) shrinks the bar to 32px and the zone follows.
      // NOTE the anchor deliberately omits BOTTOM: Smithay's
      // layer-map arrange() applies a surface's exclusive zone
      // from the edge(s) it is anchored to, and a surface anchored
      // TOP+BOTTOM hits the TOP&&BOTTOM arm, which reserves from
      // the LEFT (work area {48,0,1232,800} — wrong). Anchored
      // TOP|LEFT|RIGHT the LEFT&&RIGHT arm reserves from the top
      // (work area {0,48,1280,752}). The surface geometry is
      // unchanged either way: its size is explicit (1280x800 at
      // (0,0)), the anchor only steers the zone computation.
      zwlr_layer_surface_v1_set_exclusive_zone(layerSurface_, 48);
      zwlr_layer_surface_v1_set_keyboard_interactivity(
          layerSurface_,
          ZWLR_LAYER_SURFACE_V1_KEYBOARD_INTERACTIVITY_EXCLUSIVE);
      logLine("WAYLAND shell as layer-shell background (%dx%d)", width_,
              height_);
      wl_surface_commit(surface_);
      // Collect the initial configure before the caller presents.
      wl_display_roundtrip(display_);
      // A recreated surface starts with the default (whole-surface)
      // input region — restore the restricted one, if a present has
      // already stored it (a no-op on first construction).
      applyInputRegion(lastInputRects_);
      return;
    }
    // get_layer_surface only fails on OOM/protocol error; fall back
    // to the fullscreen toplevel below rather than running surfaceless.
    logLine("WAYLAND layer surface creation failed, falling back to toplevel");
    layerSurface_ = nullptr;
  }
  xdgSurface_ = xdg_wm_base_get_xdg_surface(xdgWmBase_, surface_);
  xdgToplevel_ = xdg_surface_get_toplevel(xdgSurface_);
  xdg_toplevel_set_title(xdgToplevel_, title_.c_str());
  xdg_toplevel_set_app_id(xdgToplevel_, appId_.c_str());
  if (fullscreen_)
    xdg_toplevel_set_fullscreen(xdgToplevel_, nullptr);
  xdg_surface_add_listener(xdgSurface_, &kXdgSurfaceListener, this);
  xdg_toplevel_add_listener(xdgToplevel_, &kXdgToplevelListener, this);
  wl_surface_commit(surface_);
  // Collect the initial configure before the caller presents.
  wl_display_roundtrip(display_);
  // As in the layer branch above: restore the restricted input
  // region on a recreated surface (a no-op on first construction).
  applyInputRegion(lastInputRects_);
}

// Window-raise fix: restrict the surface's pointer input region to
// the shell's interactive rects (see wayland.h). The region is set
// with wl_surface_set_input_region — core Wayland, honored by
// Weston 13 and by Genesis alike — and takes effect with the
// present's commit in the same frame, so no extra commit is needed
// here. The compositor copies the region on set, so the wl_region
// is destroyed right after.
void Wayland::setInputRegion(const std::vector<InputRect>& rects) {
  if (!surface_ || !compositor_)
    return;
  if (rects == lastInputRects_)
    return;
  applyInputRegion(rects);
  lastInputRects_ = rects;
}

void Wayland::applyInputRegion(const std::vector<InputRect>& rects) {
  if (!surface_ || !compositor_ || rects.empty())
    return;
  wl_region* region = wl_compositor_create_region(compositor_);
  if (!region)
    return;
  for (const auto& r : rects) {
    int x = std::max(0, r.x);
    int y = std::max(0, r.y);
    int w = std::min(r.w, width_ - x);
    int h = std::min(r.h, height_ - y);
    if (w <= 0 || h <= 0)
      continue;
    wl_region_add(region, x, y, w, h);
  }
  wl_surface_set_input_region(surface_, region);
  wl_region_destroy(region);
}

void Wayland::remap() {
  if (!surface_ || fullscreen_)
    return;
  logLine("WAYLAND remap (focus restore)");
  // Genesis: the EGL surface hangs off the surface being destroyed;
  // drop it here — the next present re-inits on the new surface.
  genesis_.reset();
  // Drop the pending frame callback: destroying the surface orphans
  // it, and a stale framePending_ would block later frame requests.
  if (frameCallback_) {
    wl_callback_destroy(frameCallback_);
    frameCallback_ = nullptr;
    framePending_ = false;
  }
  // Drop both wl_buffers (doPresent recreates them from the
  // painters, which survive — their SHM fds are independent of the
  // surface).
  for (int i = 0; i < 2; i++) {
    if (buffers_[i]) {
      wl_buffer_destroy(buffers_[i]);
      buffers_[i] = nullptr;
    }
    busy_[i] = false;
  }
  lastCommitted_ = -1;
  back_ = 0;
  if (xdgToplevel_) {
    xdg_toplevel_destroy(xdgToplevel_);
    xdgToplevel_ = nullptr;
  }
  if (xdgSurface_) {
    xdg_surface_destroy(xdgSurface_);
    xdgSurface_ = nullptr;
  }
  if (surface_) {
    wl_surface_destroy(surface_);
    surface_ = nullptr;
  }
  // The new surface has not been configured yet; the next configure
  // flushes a pending present (see present()).
  configured_ = false;
  bool wasMaximized = maximized_;
  bool wasFullscreen = appFullscreen_;
  suppressWindowState_ = true;
  createSurface();
  suppressWindowState_ = false;
  if (!surface_)
    return;
  // A maximized/fullscreen window comes back maximized/fullscreen
  // on the new surface. (The initial configure carries no states,
  // so restore the flags silently — the configure that follows
  // agrees with them.)
  if (wasMaximized && xdgToplevel_) {
    maximized_ = true;
    xdg_toplevel_set_maximized(xdgToplevel_);
  }
  if (wasFullscreen && xdgToplevel_) {
    appFullscreen_ = true;
    xdg_toplevel_set_fullscreen(xdgToplevel_, nullptr);
  }
  // Re-present the current content on the new surface. The last
  // present already cleared havePending_, so force it: pendingOps_
  // still holds the last frame, and the new surface has no buffer
  // attached until a present runs — without this the remapped
  // window stays blank (invisible) even though the compositor
  // raised it.
  havePending_ = true;
  flushPending();
}

void Wayland::minimize() {
  if (!xdgToplevel_ || fullscreen_)
    return;
  logLine("WAYLAND minimize");
  xdg_toplevel_set_minimized(xdgToplevel_);
}

void Wayland::maximize() {
  if (!xdgToplevel_ || fullscreen_ || maximized_)
    return;
  logLine("WAYLAND maximize");
  xdg_toplevel_set_maximized(xdgToplevel_);
  // Defer presents until the maximize configure is processed (see
  // sizeChangePending_ in wayland.h): the button-press release
  // re-render would otherwise commit a frame at the OLD size after
  // this request and poison the compositor's reposition.
  sizeChangePending_ = true;
  logLine("WAYLAND maximize: deferring presents until configure");
}

void Wayland::unmaximize() {
  if (!xdgToplevel_ || fullscreen_ || !maximized_)
    return;
  logLine("WAYLAND unmaximize");
  xdg_toplevel_unset_maximized(xdgToplevel_);
  // Same gate as maximize(): a commit at the maximized size after
  // this request but before the restore configure would poison the
  // restore the same way.
  sizeChangePending_ = true;
  logLine("WAYLAND unmaximize: deferring presents until configure");
}

void Wayland::setFullscreen() {
  if (!xdgToplevel_ || fullscreen_ || appFullscreen_)
    return;
  logLine("WAYLAND setFullscreen");
  xdg_toplevel_set_fullscreen(xdgToplevel_, nullptr);
  // Same gate as maximize(): a commit at the windowed size after
  // this request but before the fullscreen configure would poison
  // the compositor's reposition the same way.
  sizeChangePending_ = true;
  logLine("WAYLAND setFullscreen: deferring presents until configure");
}

void Wayland::unsetFullscreen() {
  if (!xdgToplevel_ || fullscreen_ || !appFullscreen_)
    return;
  logLine("WAYLAND unsetFullscreen");
  xdg_toplevel_unset_fullscreen(xdgToplevel_);
  // Same gate as maximize(): a commit at the fullscreen size after
  // this request but before the restore configure would poison the
  // restore the same way.
  sizeChangePending_ = true;
  logLine("WAYLAND unsetFullscreen: deferring presents until configure");
}

Wayland::~Wayland() {
  // Genesis first: its wl_egl_window hangs off the surface, so the
  // EGL surface must die before wl_surface_destroy below.
  genesis_.reset();
  if (frameCallback_)
    wl_callback_destroy(frameCallback_);
  if (buffers_[0])
    wl_buffer_destroy(buffers_[0]);
  if (buffers_[1])
    wl_buffer_destroy(buffers_[1]);
  if (xdgToplevel_)
    xdg_toplevel_destroy(xdgToplevel_);
  if (layerSurface_)
    zwlr_layer_surface_v1_destroy(layerSurface_);
  if (output_)
    wl_output_destroy(output_);
  if (xdgSurface_)
    xdg_surface_destroy(xdgSurface_);
  if (surface_)
    wl_surface_destroy(surface_);
  if (cursorSurface_)
    wl_surface_destroy(cursorSurface_);
  if (cursorTheme_)
    wl_cursor_theme_destroy(cursorTheme_);
  // Text clipboard (gap unit 2): the source and the offers die
  // with the connection; the device before the seat it hangs off,
  // the manager last among the clipboard objects.
  if (dataSource_)
    wl_data_source_destroy(dataSource_);
  if (dataOffer_)
    wl_data_offer_destroy(dataOffer_);
  if (pendingOffer_ && pendingOffer_ != dataOffer_)
    wl_data_offer_destroy(pendingOffer_);
  if (dataDevice_)
    wl_data_device_destroy(dataDevice_);
  if (dataDeviceManager_)
    wl_data_device_manager_destroy(dataDeviceManager_);
  if (pointer_)
    wl_pointer_destroy(pointer_);
  if (keyboard_)
    wl_keyboard_destroy(keyboard_);
  if (seat_)
    wl_seat_destroy(seat_);
  if (xdgWmBase_)
    xdg_wm_base_destroy(xdgWmBase_);
  if (layerShell_)
    zwlr_layer_shell_v1_destroy(layerShell_);
  if (shm_)
    wl_shm_destroy(shm_);
  if (compositor_)
    wl_compositor_destroy(compositor_);
  if (registry_)
    wl_registry_destroy(registry_);
  if (display_)
    wl_display_disconnect(display_);
}

void Wayland::onRegistryGlobal(void* data, wl_registry* registry,
                               uint32_t name, const char* interface,
                               uint32_t version) {
  Wayland* self = static_cast<Wayland*>(data);
  static const wl_seat_listener kSeatListener = {&Wayland::onSeatCapabilities,
                                                 &Wayland::onSeatName};
  static const xdg_wm_base_listener kXdgWmBaseListener = {
      &Wayland::onXdgWmBasePing};
  if (strcmp(interface, wl_compositor_interface.name) == 0) {
    // doPresent() calls wl_surface_damage_buffer, which needs a
    // wl_surface of version >= 4. Binding the compositor at 1 made
    // every surface version 1, so Weston killed the client with
    // "invalid method 9 (since 1 < 4)" and the host exited before
    // ever presenting a frame. Bind at min(advertised, 4): enough
    // for damage_buffer, nothing newer used.
    uint32_t v = version < 4 ? version : 4;
    self->compositor_ = static_cast<wl_compositor*>(
        wl_registry_bind(registry, name, &wl_compositor_interface, v));
  } else if (strcmp(interface, wl_shm_interface.name) == 0) {
    self->shm_ = static_cast<wl_shm*>(
        wl_registry_bind(registry, name, &wl_shm_interface, 1));
  } else if (strcmp(interface, wl_output_interface.name) == 0) {
    // Bind at min(advertised, 2): mode/geometry/done are v1, scale
    // is v2. The first output wins — one output in this guest.
    uint32_t v = version < 2 ? version : 2;
    static const wl_output_listener kOutputListener = {
        &Wayland::onOutputGeometry, &Wayland::onOutputMode,
        &Wayland::onOutputDone, &Wayland::onOutputScale};
    if (!self->output_) {
      self->output_ = static_cast<wl_output*>(
          wl_registry_bind(registry, name, &wl_output_interface, v));
      wl_output_add_listener(self->output_, &kOutputListener, self);
    }
  } else if (strcmp(interface, wl_seat_interface.name) == 0) {
    // Bind at min(advertised, 5): the scroll path flushes in
    // onPointerFrame, and frame/axis_discrete/axis_source are
    // wl_pointer version-5 events. Binding the seat at 1 made the
    // pointer version 1, so Weston sent axis but never frame — axis
    // deltas accumulated forever and no scroll event ever reached
    // JS (GF65: trackpad AND mouse wheel both dead, zero SCROLL
    // lines). Same class of bug as the compositor bind above.
    uint32_t v = version < 5 ? version : 5;
    self->seat_ = static_cast<wl_seat*>(
        wl_registry_bind(registry, name, &wl_seat_interface, v));
    wl_seat_add_listener(self->seat_, &kSeatListener, self);
    self->maybeCreateDataDevice();
  } else if (strcmp(interface, wl_data_device_manager_interface.name) == 0) {
    // Text clipboard (gap unit 2): the manager is core protocol
    // (version 3 carries all of data_device/data_source/data_offer).
    // Genesis advertises it since the clipboard build; Weston does
    // too. Bind at min(advertised, 3).
    uint32_t v = version < 3 ? version : 3;
    self->dataDeviceManager_ = static_cast<wl_data_device_manager*>(
        wl_registry_bind(registry, name, &wl_data_device_manager_interface,
                         v));
    self->maybeCreateDataDevice();
  } else if (strcmp(interface, xdg_wm_base_interface.name) == 0) {
    self->xdgWmBase_ = static_cast<xdg_wm_base*>(
        wl_registry_bind(registry, name, &xdg_wm_base_interface, 1));
    xdg_wm_base_add_listener(self->xdgWmBase_, &kXdgWmBaseListener, self);
  } else if (strcmp(interface, zwlr_layer_shell_v1_interface.name) == 0) {
    // Genesis advertises v4; bind at most v4.
    uint32_t v = version < 4 ? version : 4;
    self->layerShell_ = static_cast<zwlr_layer_shell_v1*>(wl_registry_bind(
        registry, name, &zwlr_layer_shell_v1_interface, v));
  }
}

void Wayland::onRegistryGlobalRemove(void* data, wl_registry* registry,
                                     uint32_t name) {
  (void)data;
  (void)registry;
  (void)name;
}

void Wayland::onOutputGeometry(void* data, wl_output* output, int32_t x,
                               int32_t y, int32_t physicalWidth,
                               int32_t physicalHeight, int32_t subpixel,
                               const char* make, const char* model,
                               int32_t transform) {
  (void)data;
  (void)output;
  (void)x;
  (void)y;
  (void)physicalWidth;
  (void)physicalHeight;
  (void)subpixel;
  (void)make;
  (void)model;
  (void)transform;
}

void Wayland::onOutputMode(void* data, wl_output* output, uint32_t flags,
                           int32_t width, int32_t height, int32_t refresh) {
  (void)output;
  (void)refresh;
  Wayland* self = static_cast<Wayland*>(data);
  // The preferred mode is the panel's native resolution; the current
  // mode is the fallback when no mode carries PREFERRED (Weston
  // marks the preferred mode current). Preferred always wins over a
  // merely current mode — the two can differ. The constructor reads
  // the result after the roundtrips.
  if (flags & WL_OUTPUT_MODE_PREFERRED) {
    self->outputWidth_ = width;
    self->outputHeight_ = height;
    self->outputPreferred_ = true;
  } else if ((flags & WL_OUTPUT_MODE_CURRENT) && !self->outputPreferred_) {
    self->outputWidth_ = width;
    self->outputHeight_ = height;
  }
}

void Wayland::onOutputDone(void* data, wl_output* output) {
  (void)data;
  (void)output;
}

void Wayland::onOutputScale(void* data, wl_output* output, int32_t factor) {
  (void)data;
  (void)output;
  (void)factor;
}

void Wayland::onSeatCapabilities(void* data, wl_seat* seat,
                                 uint32_t capabilities) {
  Wayland* self = static_cast<Wayland*>(data);
  static const wl_pointer_listener kPointerListener = {
      &Wayland::onPointerEnter, &Wayland::onPointerLeave,
      &Wayland::onPointerMotion, &Wayland::onPointerButton,
      &Wayland::onPointerAxis, &Wayland::onPointerFrame,
      &Wayland::onPointerAxisSource, &Wayland::onPointerAxisStop,
      &Wayland::onPointerAxisDiscrete};
  static const wl_keyboard_listener kKeyboardListener = {
      &Wayland::onKeyboardKeymap, &Wayland::onKeyboardEnter,
      &Wayland::onKeyboardLeave, &Wayland::onKeyboardKey,
      &Wayland::onKeyboardModifiers, &Wayland::onKeyboardRepeatInfo};
  if ((capabilities & WL_SEAT_CAPABILITY_POINTER) && !self->pointer_) {
    self->pointer_ = wl_seat_get_pointer(seat);
    wl_pointer_add_listener(self->pointer_, &kPointerListener, self);
    // The scroll path needs pointer frame events (version 5+); log
    // the bound version so the M9 check can assert the gate is open.
    logLine("WAYLAND pointer version %d",
            wl_proxy_get_version(
                reinterpret_cast<wl_proxy*>(self->pointer_)));
  }
  if ((capabilities & WL_SEAT_CAPABILITY_KEYBOARD) && !self->keyboard_) {
    self->keyboard_ = wl_seat_get_keyboard(seat);
    wl_keyboard_add_listener(self->keyboard_, &kKeyboardListener, self);
  }
}

void Wayland::onSeatName(void* data, wl_seat* seat, const char* name) {
  (void)data;
  (void)seat;
  (void)name;
}

void Wayland::onXdgWmBasePing(void* data, xdg_wm_base* base,
                              uint32_t serial) {
  (void)data;
  xdg_wm_base_pong(base, serial);
}

void Wayland::onXdgSurfaceConfigure(void* data, xdg_surface* surface,
                                    uint32_t serial) {
  Wayland* self = static_cast<Wayland*>(data);
  xdg_surface_ack_configure(surface, serial);
  self->configured_ = true;
  // Apply a deferred unmaximize restore (see restorePending_ in
  // wayland.h): the ack above cleared the compositor's maximized
  // bookkeeping, so committing the saved pre-maximize size now is
  // legal. Committing it in onXdgToplevelConfigure (before this
  // ack) made Weston raise xdg_wm_base error 4 and kill the
  // connection.
  if (self->restorePending_) {
    self->restorePending_ = false;
    if (self->savedWidth_ > 0 && self->savedHeight_ > 0) {
      logLine("WAYLAND restore to saved size %dx%d (after ack)",
              self->savedWidth_, self->savedHeight_);
      self->resize(self->savedWidth_, self->savedHeight_);
    }
  }
  // The compositor is ready for content; present anything pending.
  self->flushPending();
}

void Wayland::onLayerSurfaceConfigure(void* data,
                                      zwlr_layer_surface_v1* layerSurface,
                                      uint32_t serial, uint32_t width,
                                      uint32_t height) {
  Wayland* self = static_cast<Wayland*>(data);
  zwlr_layer_surface_v1_ack_configure(layerSurface, serial);
  self->configured_ = true;
  // The first configure can carry the compositor's fallback size
  // (Genesis sends it before the client's set_size is read); the
  // corrected size follows the first commit. Honor whatever size
  // arrives — resize() is a no-op for the current size, and a
  // corrected configure later re-lays out at the right size.
  if (width > 0 && height > 0 &&
      (static_cast<int>(width) != self->width_ ||
       static_cast<int>(height) != self->height_)) {
    self->resize(static_cast<int>(width), static_cast<int>(height));
  }
  // The compositor is ready for content; present anything pending.
  self->flushPending();
}

void Wayland::onLayerSurfaceClosed(void* data,
                                   zwlr_layer_surface_v1* layerSurface) {
  (void)data;
  (void)layerSurface;
  logLine("WAYLAND layer surface closed by compositor");
}

void Wayland::onXdgToplevelConfigure(void* data, xdg_toplevel* toplevel,
                                     int32_t width, int32_t height,
                                     wl_array* states) {
  (void)toplevel;
  Wayland* self = static_cast<Wayland*>(data);
  // The configure answers a maximize/unmaximize request (or a resize
  // drag); either way the size-change window is over — presents may
  // flow again. resize() below (or the surface configure's
  // flushPending) replays any deferred present.
  self->sizeChangePending_ = false;
  // Track the maximized + fullscreen flags from the states array
  // (maximize/unmaximize, setFullscreen/unsetFullscreen, or a
  // title-bar drag restoring a maximized window). The flags can
  // change in a configure that carries no size, so parse them before
  // the size early-return below.
  bool maximized = false;
  bool appFullscreen = false;
  if (states) {
    // wl_array_for_each does not compile in C++ (void* assignment),
    // so walk the array by hand.
    for (size_t i = 0; i + sizeof(uint32_t) <= states->size;
         i += sizeof(uint32_t)) {
      uint32_t s = *reinterpret_cast<uint32_t*>(
          static_cast<char*>(states->data) + i);
      if (s == XDG_TOPLEVEL_STATE_MAXIMIZED)
        maximized = true;
      else if (s == XDG_TOPLEVEL_STATE_FULLSCREEN)
        appFullscreen = true;
    }
  }
  bool maxChanged = (maximized != self->maximized_);
  bool fsChanged = (appFullscreen != self->appFullscreen_);
  bool flagChanged = maxChanged || fsChanged;
  // Whether the window was fully windowed before this configure —
  // read before the assignments below update the flags.
  const bool wasWindowed = !self->maximized_ && !self->appFullscreen_;
  if (maxChanged)
    self->maximized_ = maximized;
  if (fsChanged)
    self->appFullscreen_ = appFullscreen;
  // Save the pre-transition size (before resize() below runs) so a
  // configure that carries no size can restore to it — the same rule
  // for unmaximize and for unfullscreen. Arm the settle commit on
  // either transition (see maximizeSettlePending_ in wayland.h): on
  // the next frame callback after this configure, commit once more
  // so the compositor gets a second, definitely-armed chance to
  // reposition the window.
  if (flagChanged) {
    // Save the pre-transition size only when entering the FIRST
    // expanded state — i.e. the window was fully windowed before
    // this configure. Entering fullscreen from maximized (or arming
    // maximized under a fullscreen window) must not overwrite the
    // pre-maximize size, or the later unmaximize "restores" to the
    // maximized size and the window never comes back windowed
    // (genesis-check §1i restore-after-fullscreen).
    if (((maxChanged && maximized) || (fsChanged && appFullscreen)) &&
        wasWindowed) {
      self->savedWidth_ = self->width_;
      self->savedHeight_ = self->height_;
    }
    self->maximizeSettlePending_ = true;
  }
  // Notify the JS window-state handler AFTER any resize below: the
  // handler re-renders the title bar, which presents a frame. If it
  // runs before the resize, that present is at the OLD size — and a
  // stale old-size commit followed back-to-back by the new-size
  // commit leaves a maximized window at its cascade position (the
  // compositor applies the maximized position on the first
  // post-configure commit only; verified against Weston 13 with a
  // minimal client). Resizing first makes every post-configure
  // commit the new size.
  auto notifyState = [&]() {
    if (flagChanged && !self->suppressWindowState_) {
      logLine("WAYLAND toplevel %s%s", maximized ? "maximized" : "restored",
              appFullscreen ? " fullscreen" : "");
      if (self->windowStateHandler_)
        self->windowStateHandler_(maximized, appFullscreen, self->active_);
    }
  };
  // M9: honor the compositor's size. Zero means "no opinion" — the
  // client keeps its size (Weston sends 0,0 for the initial
  // fullscreen configure when the output mode already matches).
  // A resize drag ends with a configure carrying the new size; the
  // fullscreen shell gets one when the output mode changes. App
  // windows clamp to the minimum size.
  // Exception: on unmaximize/unfullscreen, a sizeless configure
  // means "restore to your pre-transition size" — the client keeps
  // the expanded size otherwise, and the window stays fullscreen.
  // (Weston sends 0,0 on unmaximize when it has no saved size;
  // verified in CI: the restore configure carried no size and no
  // resize ran.) Only when NEITHER expanded state remains: a
  // fullscreen window that unmaximizes stays fullscreen.
  // Defer the resize to onXdgSurfaceConfigure (restorePending_):
  // committing 800x500 before acking the configure makes Weston
  // raise xdg_wm_base error 4 and kill the connection.
  if (width <= 0 || height <= 0) {
    if (flagChanged && !maximized && !appFullscreen &&
        self->savedWidth_ > 0 && self->savedHeight_ > 0) {
      logLine("WAYLAND restore to saved size %dx%d deferred (sizeless configure)",
              self->savedWidth_, self->savedHeight_);
      self->restorePending_ = true;
    }
    notifyState();
    return;
  }
  int w = width;
  int h = height;
  if (!self->fullscreen_) {
    if (w < kMinWidth)
      w = kMinWidth;
    if (h < kMinHeight)
      h = kMinHeight;
  }
  if (w == self->width_ && h == self->height_) {
    // Same exception as above: on unmaximize/unfullscreen the
    // compositor may echo the expanded size instead of the restored
    // one; restore to the saved pre-transition size (deferred to
    // after the ack, as above).
    if (flagChanged && !maximized && !appFullscreen &&
        self->savedWidth_ > 0 && self->savedHeight_ > 0 &&
        (self->savedWidth_ != w || self->savedHeight_ != h)) {
      logLine("WAYLAND restore to saved size %dx%d deferred (configure echoed maximized size)",
              self->savedWidth_, self->savedHeight_);
      self->restorePending_ = true;
    }
    notifyState();
    return;
  }
  self->resize(w, h);
  notifyState();
}

void Wayland::resize(int width, int height) {
  if (width <= 0 || height <= 0)
    return;
  if (width == width_ && height == height_)
    return;
  logLine("WAYLAND resize %dx%d -> %dx%d", width_, height_, width, height);
  // Drop both wl_buffers: they reference the old SHM fds at the old
  // size, and doPresent recreates them from the resized painters.
  // The compositor may still be reading a just-committed buffer; the
  // presents here are seconds apart, so the residual tear risk is
  // the same transient class the unconditional presents already
  // accept (see doPresent).
  for (int i = 0; i < 2; i++) {
    if (buffers_[i]) {
      wl_buffer_destroy(buffers_[i]);
      buffers_[i] = nullptr;
    }
    busy_[i] = false;
  }
  lastCommitted_ = -1;
  back_ = 0;
  bool ok = true;
  for (int i = 0; i < 2; i++)
    ok = painters_[i]->resize(width, height) && ok;
  if (!ok) {
    logLine("WAYLAND resize failed (painter)");
    return;
  }
  width_ = width;
  height_ = height;
  // Genesis: the EGL window surface tracks the surface size.
  if (genesis_)
    genesis_->resize(width, height);
  // The size handler re-lays out JS and presents at the new size.
  // If it does not present synchronously (the usual case under TCG —
  // the JS re-layout takes seconds), force a present of the last
  // frame at the new size now: the compositor repositions a maximized
  // window on the first commit at the new size, so without this the
  // window sits at its old (cascade) position until JS catches up
  // (M9 CI: the maximized calculator stayed at (169,521) for 4+ s
  // because the first new-size commit waited on the JS re-layout).
  // The forced frame repaints the old layout in the top-left of the
  // new buffer; the JS present replaces it.
  int committedBefore = lastCommitted_;
  if (sizeHandler_)
    sizeHandler_(width, height);
  if (lastCommitted_ == committedBefore)
    havePending_ = true;
  if (havePending_)
    flushPending();
}

void Wayland::onXdgToplevelClose(void* data, xdg_toplevel* toplevel) {
  (void)toplevel;
  Wayland* self = static_cast<Wayland*>(data);
  if (self->closeHandler_) {
    logLine("WAYLAND toplevel close requested");
    self->closeHandler_();
    return;
  }
  logLine("WAYLAND toplevel close requested (ignoring — shell is not closable)");
}

void Wayland::onBufferReleaseCb(void* data, wl_buffer* buffer) {
  Wayland* self = static_cast<Wayland*>(data);
  int index = (int)(intptr_t)wl_proxy_get_user_data((wl_proxy*)buffer);
  self->onBufferRelease(index);
}

void Wayland::onBufferRelease(int index) {
  if (index < 0 || index > 1)
    return;
  busy_[index] = false;
  flushPending();
}

void Wayland::onFrameDoneCb(void* data, wl_callback* callback,
                            uint32_t time) {
  Wayland* self = static_cast<Wayland*>(data);
  (void)time;
  wl_callback_destroy(callback);
  if (self->frameCallback_ == callback)
    self->frameCallback_ = nullptr;
  self->onFrameDone();
}

void Wayland::onFrameDone() {
  framePending_ = false;
  // The compositor presented a frame, which always shows the latest
  // committed buffer — so the OTHER buffer is off-screen now and
  // reusable. This is what unblocks presents when wl_buffer.release
  // never arrives (this guest: Weston never releases these SHM
  // buffers — zero releases across a whole M2 run while every
  // present after the second stalled). The presented frame includes
  // the latest commit: the frame callback was requested after it,
  // and presents here are seconds apart while the callback lands
  // within ~400ms of the commit.
  if (lastCommitted_ >= 0)
    busy_[1 - lastCommitted_] = false;
  flushPending();
  // Maximize/restore settle (see maximizeSettlePending_ in
  // wayland.h): the compositor has now presented a frame at the new
  // size, so commit once more — a second, definitely-armed chance
  // to reposition the window.
  if (maximizeSettlePending_) {
    maximizeSettlePending_ = false;
    logLine("WAYLAND settle commit after maximize/restore");
    havePending_ = true;
    flushPending();
  }
  if (frameHandler_)
    frameHandler_();
}

void Wayland::onPointerEnter(void* data, wl_pointer* pointer, uint32_t serial,
                             wl_surface* surface, wl_fixed_t sx,
                             wl_fixed_t sy) {
  Wayland* self = static_cast<Wayland*>(data);
  (void)pointer;
  (void)surface;
  self->pointerX_ = wl_fixed_to_double(sx);
  self->pointerY_ = wl_fixed_to_double(sy);
  // The enter serial is the only one wl_pointer_set_cursor accepts:
  // without it Weston shows no cursor at all (the invisible-cursor
  // bug — nothing in the guest ever set one).
  self->setCursor(serial);
  if (self->pointerHandler_)
    self->pointerHandler_("enter", self->pointerX_, self->pointerY_, 0, false,
                          self->modifiers_);
}

// Load the default arrow cursor and hand it to the compositor for
// this pointer enter. One static arrow for the whole shell/apps —
// no per-surface cursors. Loads lazily: shm_ is bound by the first
// enter, and a failed theme load is logged once, not retried every
// enter (a missing theme would otherwise spam the serial log).
void Wayland::setCursor(uint32_t serial) {
  if (!pointer_ || !shm_ || !compositor_)
    return;
  if (!cursorTried_) {
    cursorTried_ = true;
    // Load "Adwaita" by name, not the default theme: the image's
    // default theme (usr/share/icons/default/index.theme) is a
    // dangling symlink to /etc/alternatives/x-cursor-theme, which
    // does not exist in the image — so the default lookup finds no
    // cursor and Weston shows nothing. Adwaita's cursors (including
    // left_ptr) are staged in the image.
    cursorTheme_ = wl_cursor_theme_load("Adwaita", 24, shm_);
    if (!cursorTheme_) {
      logLine("WAYLAND cursor theme load failed (Adwaita)");
      return;
    }
    cursor_ = wl_cursor_theme_get_cursor(cursorTheme_, "left_ptr");
    if (!cursor_ || cursor_->image_count < 1) {
      logLine("WAYLAND cursor left_ptr not found in theme");
      return;
    }
    cursorSurface_ = wl_compositor_create_surface(compositor_);
    if (!cursorSurface_) {
      logLine("WAYLAND cursor surface creation failed");
      return;
    }
    wl_cursor_image* image = cursor_->images[0];
    wl_buffer* buffer = wl_cursor_image_get_buffer(image);
    if (!buffer) {
      logLine("WAYLAND cursor image has no buffer");
      return;
    }
    wl_surface_attach(cursorSurface_, buffer, 0, 0);
    wl_surface_damage(cursorSurface_, 0, 0, image->width, image->height);
    wl_surface_commit(cursorSurface_);
  }
  if (!cursor_ || !cursorSurface_)
    return;
  wl_cursor_image* image = cursor_->images[0];
  wl_pointer_set_cursor(pointer_, serial, cursorSurface_, image->hotspot_x,
                        image->hotspot_y);
  if (!cursorLogged_) {
    cursorLogged_ = true;
    logLine("WAYLAND cursor set (left_ptr %dx%d hotspot %d,%d)", image->width,
            image->height, image->hotspot_x, image->hotspot_y);
  }
}

void Wayland::onPointerLeave(void* data, wl_pointer* pointer, uint32_t serial,
                             wl_surface* surface) {
  Wayland* self = static_cast<Wayland*>(data);
  (void)pointer;
  (void)serial;
  (void)surface;
  if (self->pointerHandler_)
    self->pointerHandler_("leave", self->pointerX_, self->pointerY_, 0, false,
                          self->modifiers_);
}

void Wayland::onPointerMotion(void* data, wl_pointer* pointer, uint32_t time,
                              wl_fixed_t sx, wl_fixed_t sy) {
  Wayland* self = static_cast<Wayland*>(data);
  (void)pointer;
  (void)time;
  self->pointerX_ = wl_fixed_to_double(sx);
  self->pointerY_ = wl_fixed_to_double(sy);
  if (self->pointerHandler_)
    self->pointerHandler_("motion", self->pointerX_, self->pointerY_, 0,
                          false, self->modifiers_);
}

void Wayland::onPointerButton(void* data, wl_pointer* pointer, uint32_t serial,
                              uint32_t time, uint32_t button, uint32_t state) {
  Wayland* self = static_cast<Wayland*>(data);
  (void)pointer;
  // The serial is the clipboard's set_selection serial too (see
  // onKeyboardKey): a click is an input event, and a copy made
  // right after it carries this serial.
  self->lastInputSerial_ = serial;
  // M9 move + resize (app windows only — the shell is fullscreen).
  // Left-button press in the title bar (40px, minus the close-X
  // zone) starts an interactive move; a press in the 8px right /
  // bottom edge strips (or the bottom-right corner) starts an
  // interactive resize. The compositor owns the drag from here: it
  // sends a configure with the new size on release, which flows
  // through onXdgToplevelConfigure. The press is still forwarded to
  // JS below — the title bar holds no pressables, and the close X
  // is outside the move region, so nothing in JS fires for a drag.
  // A second press in the move region within 500ms is a double-
  // click: it toggles fullscreen instead of starting a move grab
  // (the first press already started one, which ends on release).
  // It also fires while fullscreen — that is the fullscreen exit
  // (the middle button maximizes now, so the double-click is the
  // only way out). A fullscreen or maximized window still never
  // starts a move grab: it has nowhere to move to.
  if (state == WL_POINTER_BUTTON_STATE_PRESSED && button == 0x110 &&
      !self->fullscreen_ && self->xdgToplevel_ && self->seat_) {
    const double x = self->pointerX_;
    const double y = self->pointerY_;
    const int w = self->width_;
    const int h = self->height_;
    uint32_t edges = XDG_TOPLEVEL_RESIZE_EDGE_NONE;
    if (x >= w - kResizeEdge && y >= h - kResizeEdge)
      edges = XDG_TOPLEVEL_RESIZE_EDGE_BOTTOM_RIGHT;
    else if (x >= w - kResizeEdge)
      edges = XDG_TOPLEVEL_RESIZE_EDGE_RIGHT;
    else if (y >= h - kResizeEdge)
      edges = XDG_TOPLEVEL_RESIZE_EDGE_BOTTOM;
    if (edges != XDG_TOPLEVEL_RESIZE_EDGE_NONE) {
      xdg_toplevel_resize(self->xdgToplevel_, self->seat_, serial, edges);
    } else if (y < kTitleBarHeight && x < w - kCloseZoneWidth) {
      bool doubleClick = self->haveLastTitleBarPress_ &&
                         (time - self->lastTitleBarPressMs_) < 500;
      if (doubleClick) {
        self->haveLastTitleBarPress_ = false;
        if (self->appFullscreen_)
          self->unsetFullscreen();
        else
          self->setFullscreen();
      } else {
        // A maximized window cannot move (it is locked to the work
        // area; the compositor does not unmaximize on move), so do
        // not start a move grab for it. The grab is a no-op for
        // movement, and its pointer capture interferes with the
        // second press of a restore double-click: on the maximized
        // window the second press is lost below the compositor (no
        // POINTER BUTTON line) and the unmaximize never fires, while
        // the identical maximize double-click on a windowed window
        // works. Just record the press so the double-click can
        // restore; the windowed case still starts the grab.
        if (!self->appFullscreen_ && !self->maximized_) {
          xdg_toplevel_move(self->xdgToplevel_, self->seat_, serial);
        }
        self->lastTitleBarPressMs_ = time;
        self->haveLastTitleBarPress_ = true;
      }
    }
  }
  if (self->pointerHandler_)
    self->pointerHandler_("button", self->pointerX_, self->pointerY_, button,
                          state == WL_POINTER_BUTTON_STATE_PRESSED,
                          self->modifiers_);
}

void Wayland::onPointerAxis(void* data, wl_pointer* pointer, uint32_t time,
                            uint32_t axis, wl_fixed_t value) {
  Wayland* self = static_cast<Wayland*>(data);
  (void)pointer;
  (void)time;
  // GF65 scroll fix: accumulate the delta; onPointerFrame flushes
  // one scroll event per frame. Vertical positive = scroll down,
  // horizontal positive = scroll right — the renderer's scrollAt
  // convention, forwarded unchanged.
  const double v = wl_fixed_to_double(value);
  if (axis == WL_POINTER_AXIS_VERTICAL_SCROLL) {
    self->axisAccumY_ += v;
  } else if (axis == WL_POINTER_AXIS_HORIZONTAL_SCROLL) {
    self->axisAccumX_ += v;
  }
  self->axisPending_ = true;
}

void Wayland::onPointerFrame(void* data, wl_pointer* pointer) {
  Wayland* self = static_cast<Wayland*>(data);
  (void)pointer;
  if (!self->axisPending_)
    return;
  // A frame with discrete wheel steps scrolls by clicks, not by the
  // raw axis value (libinput reports ~10 axis units per click next
  // to the discrete event). A frame with no discrete steps is a
  // smooth trackpad gesture: forward the accumulated pixels as-is.
  const double dx = self->axisDiscreteX_ != 0
                        ? self->axisDiscreteX_ * kWheelStepPx
                        : self->axisAccumX_;
  const double dy = self->axisDiscreteY_ != 0
                        ? self->axisDiscreteY_ * kWheelStepPx
                        : self->axisAccumY_;
  self->axisAccumX_ = 0;
  self->axisAccumY_ = 0;
  self->axisDiscreteX_ = 0;
  self->axisDiscreteY_ = 0;
  self->axisPending_ = false;
  if (self->scrollHandler_)
    self->scrollHandler_(self->pointerX_, self->pointerY_, dx, dy);
}

void Wayland::onPointerAxisSource(void* data, wl_pointer* pointer,
                                  uint32_t axis_source) {
  (void)data;
  (void)pointer;
  (void)axis_source;
}

void Wayland::onPointerAxisStop(void* data, wl_pointer* pointer, uint32_t time,
                                uint32_t axis) {
  (void)data;
  (void)pointer;
  (void)time;
  (void)axis;
}

void Wayland::onPointerAxisDiscrete(void* data, wl_pointer* pointer,
                                    uint32_t axis, int32_t discrete) {
  Wayland* self = static_cast<Wayland*>(data);
  (void)pointer;
  if (axis == WL_POINTER_AXIS_VERTICAL_SCROLL) {
    self->axisDiscreteY_ += discrete;
  } else if (axis == WL_POINTER_AXIS_HORIZONTAL_SCROLL) {
    self->axisDiscreteX_ += discrete;
  }
  self->axisPending_ = true;
}

void Wayland::onKeyboardKeymap(void* data, wl_keyboard* keyboard,
                               uint32_t format, int32_t fd, uint32_t size) {
  (void)data;
  (void)keyboard;
  (void)format;
  close(fd);
  (void)size;
}

void Wayland::onKeyboardEnter(void* data, wl_keyboard* keyboard,
                              uint32_t serial, wl_surface* surface,
                              wl_array* keys) {
  Wayland* self = static_cast<Wayland*>(data);
  (void)keyboard;
  (void)serial;
  (void)surface;
  (void)keys;
  // App windows only: the shell's keyboard focus never reaches JS.
  // The compositor gives the window keyboard focus (a click on it,
  // or the focus path on launch); the title bar renders active.
  if (self->fullscreen_ || self->active_)
    return;
  self->active_ = true;
  logLine("WAYLAND keyboard focus gained");
  if (self->windowStateHandler_)
    self->windowStateHandler_(self->maximized_, self->appFullscreen_, true);
}

void Wayland::onKeyboardLeave(void* data, wl_keyboard* keyboard,
                              uint32_t serial, wl_surface* surface) {
  Wayland* self = static_cast<Wayland*>(data);
  (void)keyboard;
  (void)serial;
  (void)surface;
  // App windows only (see onKeyboardEnter). Clicking the desktop
  // gives the shell keyboard focus, so the window dims.
  if (self->fullscreen_ || !self->active_)
    return;
  self->active_ = false;
  logLine("WAYLAND keyboard focus lost");
  if (self->windowStateHandler_)
    self->windowStateHandler_(self->maximized_, self->appFullscreen_, false);
}

void Wayland::onKeyboardKey(void* data, wl_keyboard* keyboard, uint32_t serial,
                            uint32_t time, uint32_t key, uint32_t state) {
  Wayland* self = static_cast<Wayland*>(data);
  (void)keyboard;
  (void)time;
  // The serial is the clipboard's set_selection serial: the Ctrl+C
  // press that triggers a copy carries it (see setClipboardText).
  self->lastInputSerial_ = serial;
  // Shift keys (evdev 42 left, 54 right) are modifiers, not input:
  // track the state and do not forward them as key events. Ctrl /
  // Alt / Meta are tracked the same way but ARE forwarded, with the
  // modifier snapshot attached — JS sees the modifier's own
  // press/release as well as the state it lends to the next key.
  self->modifiers_.onKey(key, state == WL_KEYBOARD_KEY_STATE_PRESSED);
  if (self->modifiers_.isShiftKey(key))
    return;
  if (self->keyHandler_)
    self->keyHandler_(key, state == WL_KEYBOARD_KEY_STATE_PRESSED,
                      self->modifiers_);
}

void Wayland::onKeyboardModifiers(void* data, wl_keyboard* keyboard,
                                  uint32_t serial, uint32_t mods_depressed,
                                  uint32_t mods_latched, uint32_t mods_locked,
                                  uint32_t group) {
  (void)data;
  (void)keyboard;
  (void)serial;
  // Deliberately unused: the modifiers bitmask needs the xkb
  // keymap to say which bit is Ctrl / Alt / Super, and the host
  // closes the keymap fd unread (onKeyboardKeymap). Modifier state
  // comes from the key events instead, tracked by evdev keycode in
  // onKeyboardKey — layout-independent, same as Shift always was.
  (void)mods_depressed;
  (void)mods_latched;
  (void)mods_locked;
  (void)group;
}

void Wayland::onKeyboardRepeatInfo(void* data, wl_keyboard* keyboard,
                                   int32_t rate, int32_t delay) {
  (void)data;
  (void)keyboard;
  (void)rate;
  (void)delay;
}

// --- Text clipboard (gap unit 2, wl_data_device) -------------------------
//
// Copy offers our text to the compositor; paste reads the
// compositor's current selection into the cache. The bytes are the
// user's text — no handler here logs them, only the MIME type.
//
// The compositor only lets the keyboard-focused client set the
// selection (Smithay enforces it): a copy happens on the Ctrl+C key
// press, when this surface holds focus, so the rule holds. When
// unfocused the set is silently ignored server-side and the text
// stays in the local cache only.

void Wayland::maybeCreateDataDevice() {
  if (dataDevice_ || !dataDeviceManager_ || !seat_)
    return;
  static const wl_data_device_listener kDataDeviceListener = {
      &Wayland::onDataDeviceDataOffer, &Wayland::onDataDeviceEnter,
      &Wayland::onDataDeviceLeave, &Wayland::onDataDeviceMotion,
      &Wayland::onDataDeviceDrop, &Wayland::onDataDeviceSelection};
  dataDevice_ =
      wl_data_device_manager_get_data_device(dataDeviceManager_, seat_);
  wl_data_device_add_listener(dataDevice_, &kDataDeviceListener, this);
}

void Wayland::setClipboardText(const std::string& text) {
  clipboard_.set(text);
  if (!dataDevice_)
    return; // No manager (or headless): the local cache is the clipboard.
  // Drop our previous offer first: destroying it clears the old
  // selection server-side, and the new offer below replaces it in
  // the same flush. Waiting for the compositor's `cancelled` event
  // instead would leave the old source live while the new one is
  // set — and a `cancelled` already in flight for a destroyed
  // source is skipped by the pointer check in onDataSourceCancelled.
  if (dataSource_) {
    wl_data_source_destroy(dataSource_);
    dataSource_ = nullptr;
  }
  static const wl_data_source_listener kDataSourceListener = {
      &Wayland::onDataSourceTarget, &Wayland::onDataSourceSend,
      &Wayland::onDataSourceCancelled,
      &Wayland::onDataSourceDndDropPerformed,
      &Wayland::onDataSourceDndFinished, &Wayland::onDataSourceAction};
  dataSource_ = wl_data_device_manager_create_data_source(dataDeviceManager_);
  wl_data_source_add_listener(dataSource_, &kDataSourceListener, this);
  wl_data_source_offer(dataSource_, kClipboardTextMime);
  wl_data_device_set_selection(dataDevice_, dataSource_, lastInputSerial_);
  logLine("WAYLAND clipboard copy offered");
}

bool Wayland::startFileDrag(const std::vector<std::string>& paths) {
  if (!dataDevice_ || !surface_ || paths.empty())
    return false; // No manager (or headless): no compositor drag.
  // Drop a previous drag source first (a drag that never finished):
  // destroying it cancels the old drag server-side, and a
  // `cancelled` already in flight for it is skipped by the pointer
  // check in onDataSourceCancelled.
  if (dragSource_) {
    wl_data_source_destroy(dragSource_);
    dragSource_ = nullptr;
  }
  static const wl_data_source_listener kDragSourceListener = {
      &Wayland::onDataSourceTarget, &Wayland::onDataSourceSend,
      &Wayland::onDataSourceCancelled,
      &Wayland::onDataSourceDndDropPerformed,
      &Wayland::onDataSourceDndFinished, &Wayland::onDataSourceAction};
  dragSource_ = wl_data_device_manager_create_data_source(dataDeviceManager_);
  wl_data_source_add_listener(dragSource_, &kDragSourceListener, this);
  wl_data_source_offer(dragSource_, kFileDragMime);
  wl_data_source_set_actions(
      dragSource_, WL_DATA_DEVICE_MANAGER_DND_ACTION_MOVE |
                       WL_DATA_DEVICE_MANAGER_DND_ACTION_COPY);
  dragUris_ = buildUriList(paths);
  dragDropPerformed_ = false;
  // lastInputSerial_ is the button-press serial (set in
  // onPointerButton): the compositor requires the serial of the
  // press that started the drag, so a stale or zero serial makes
  // the drag fail silently. No icon in v1 — the drag is shown by
  // the target's hover highlight and the source's drag chip.
  wl_data_device_start_drag(dataDevice_, dragSource_, surface_, nullptr,
                            lastInputSerial_);
  logLine("WAYLAND file drag started (%zu files)", paths.size());
  return true;
}

bool Wayland::startTextDrag(const std::string& text) {
  if (!dataDevice_ || !surface_ || text.empty())
    return false; // No manager (or headless): no compositor drag.
  // Drop a previous drag source first (a drag that never finished):
  // destroying it cancels the old drag server-side, and a
  // `cancelled` already in flight for it is skipped by the pointer
  // check in onDataSourceCancelled.
  if (dragSource_) {
    wl_data_source_destroy(dragSource_);
    dragSource_ = nullptr;
  }
  static const wl_data_source_listener kDragSourceListener = {
      &Wayland::onDataSourceTarget, &Wayland::onDataSourceSend,
      &Wayland::onDataSourceCancelled,
      &Wayland::onDataSourceDndDropPerformed,
      &Wayland::onDataSourceDndFinished, &Wayland::onDataSourceAction};
  dragSource_ = wl_data_device_manager_create_data_source(dataDeviceManager_);
  wl_data_source_add_listener(dragSource_, &kDragSourceListener, this);
  wl_data_source_offer(dragSource_, kClipboardTextMime);
  wl_data_source_set_actions(
      dragSource_, WL_DATA_DEVICE_MANAGER_DND_ACTION_MOVE |
                       WL_DATA_DEVICE_MANAGER_DND_ACTION_COPY);
  dragText_ = text;
  dragAction_.clear();
  dragDropPerformed_ = false;
  // lastInputSerial_ is the button-press serial (set in
  // onPointerButton): the compositor requires the serial of the
  // press that started the drag, so a stale or zero serial makes
  // the drag fail silently. No icon in v1 — the drag is shown by
  // the target's drop caret and the source's selection.
  wl_data_device_start_drag(dataDevice_, dragSource_, surface_, nullptr,
                            lastInputSerial_);
  logLine("WAYLAND text drag started (%zu bytes)", text.size());
  return true;
}

void Wayland::onDataSourceTarget(void* data, wl_data_source* source,
                                 const char* mime_type) {
  (void)data;
  (void)source;
  (void)mime_type;
  // A reader picked a MIME type; the bytes go out in onDataSourceSend.
}

void Wayland::onDataSourceSend(void* data, wl_data_source* source,
                               const char* mime_type, int32_t fd) {
  Wayland* self = static_cast<Wayland*>(data);
  if (mime_type && strcmp(mime_type, kFileDragMime) == 0 &&
      source == self->dragSource_) {
    // A file-drag target asked for our URI list. The send is the
    // handoff the drop waits on: log it, so a 0-file drop can be
    // told apart from a send that never ran.
    logLine("WAYLAND file drag send mime=%s bytes=%zu", mime_type,
            self->dragUris_.size());
    writeTextToFd(fd, self->dragUris_);
  } else if (mime_type && strcmp(mime_type, kClipboardTextMime) == 0 &&
             source == self->dragSource_) {
    // A text-drag target asked for our dragged text. The send is
    // the handoff the drop waits on: log the byte count only, never
    // the text itself (clipboard rule — the bytes are the user's
    // text). This branch must precede the clipboard fallback below,
    // or a drag target would be served the clipboard instead.
    logLine("WAYLAND text drag send mime=%s bytes=%zu", mime_type,
            self->dragText_.size());
    writeTextToFd(fd, self->dragText_);
  } else if (mime_type && strcmp(mime_type, kClipboardTextMime) == 0) {
    writeTextToFd(fd, self->clipboard_.get());
  }
  close(fd);
}

void Wayland::onDataSourceCancelled(void* data, wl_data_source* source) {
  Wayland* self = static_cast<Wayland*>(data);
  // Our selection was replaced (by another client's copy, or by our
  // own newer copy — which already nulled the pointer, so the check
  // below skips it). Only destroy the live current source: a
  // `cancelled` already in flight for a source we destroyed
  // ourselves must never be dereferenced.
  if (source == self->dataSource_) {
    wl_data_source_destroy(source);
    self->dataSource_ = nullptr;
    return;
  }
  if (source == self->dragSource_) {
    // Our drag was aborted (or the target refused it): the drag
    // ended without a drop. Tell JS so it clears its drag state.
    wl_data_source_destroy(source);
    self->dragSource_ = nullptr;
    if (self->dragHandler_) {
      DragEvent ev;
      ev.type = "dragend";
      ev.dropped = false;
      ev.action = self->dragAction_;
      self->dragHandler_(ev);
    }
  }
}

void Wayland::onDataSourceDndDropPerformed(void* data,
                                           wl_data_source* source) {
  Wayland* self = static_cast<Wayland*>(data);
  if (source == self->dragSource_)
    self->dragDropPerformed_ = true;
}

void Wayland::onDataSourceDndFinished(void* data, wl_data_source* source) {
  Wayland* self = static_cast<Wayland*>(data);
  if (source != self->dragSource_)
    return;
  // The target finished (or the drag was cancelled): the drag is
  // over, the source object is dead server-side, and JS gets the
  // end report — dropped is true only when a target accepted the
  // drop (see onDataSourceDndDropPerformed), and action is the
  // target's choice ("" when it never chose — JS treats that as a
  // copy and never deletes the source selection).
  wl_data_source_destroy(source);
  self->dragSource_ = nullptr;
  if (self->dragHandler_) {
    DragEvent ev;
    ev.type = "dragend";
    ev.dropped = self->dragDropPerformed_;
    ev.action = self->dragAction_;
    self->dragHandler_(ev);
  }
}

void Wayland::onDataSourceAction(void* data, wl_data_source* source,
                                uint32_t dnd_action) {
  Wayland* self = static_cast<Wayland*>(data);
  if (source != self->dragSource_)
    return; // A selection has no DnD action.
  // The target chose how the drop behaves. For a file drag the
  // choice is the target's business (it performs the move); for a
  // text drag the SOURCE deletes its selection, and only on MOVE
  // (gap unit 16) — so the choice is recorded here for the dragend
  // report, because that event carries no action of its own. An
  // unrecorded action stays empty, and JS treats it as a copy (the
  // safe default: never delete on an unknown action).
  if (dnd_action == WL_DATA_DEVICE_MANAGER_DND_ACTION_MOVE)
    self->dragAction_ = "move";
  else if (dnd_action == WL_DATA_DEVICE_MANAGER_DND_ACTION_COPY)
    self->dragAction_ = "copy";
}

void Wayland::onDataOfferOffer(void* data, wl_data_offer* offer,
                               const char* mime_type) {
  Wayland* self = static_cast<Wayland*>(data);
  if (offer == self->pendingOffer_ && mime_type)
    self->pendingMimes_.push_back(mime_type);
}

void Wayland::onDataOfferSourceActions(void* data, wl_data_offer* offer,
                                       uint32_t actions) {
  (void)data;
  (void)offer;
  (void)actions;
}

void Wayland::onDataOfferAction(void* data, wl_data_offer* offer,
                                uint32_t dnd_action) {
  (void)data;
  (void)offer;
  (void)dnd_action;
}

void Wayland::onDataDeviceDataOffer(void* data, wl_data_device* device,
                                    wl_data_offer* offer) {
  Wayland* self = static_cast<Wayland*>(data);
  (void)device;
  static const wl_data_offer_listener kDataOfferListener = {
      &Wayland::onDataOfferOffer, &Wayland::onDataOfferSourceActions,
      &Wayland::onDataOfferAction};
  // The offer's MIME events arrive next, then the selection event
  // names this offer (or never does — an offer that never becomes
  // the selection is dropped in onDataDeviceSelection).
  if (self->pendingOffer_ && self->pendingOffer_ != self->dataOffer_)
    wl_data_offer_destroy(self->pendingOffer_);
  self->pendingOffer_ = offer;
  self->pendingMimes_.clear();
  wl_data_offer_add_listener(offer, &kDataOfferListener, self);
}

void Wayland::onDataDeviceEnter(void* data, wl_data_device* device,
                                uint32_t serial, wl_surface* surface,
                                wl_fixed_t x, wl_fixed_t y,
                                wl_data_offer* offer) {
  Wayland* self = static_cast<Wayland*>(data);
  (void)device;
  (void)surface;
  // The offer's MIME events precede the enter (the compositor sends
  // data_offer + offer(MIME) first); take the list from the pending
  // offer when this is the offer we track. A drag from another
  // client is the only way an offer enters this surface — the
  // selection never arrives as an enter.
  std::vector<std::string> mimes;
  if (offer && offer == self->pendingOffer_)
    mimes = self->pendingMimes_;
  self->pendingOffer_ = nullptr;
  self->pendingMimes_.clear();
  self->dragOffer_ = offer;
  self->dragOfferMimes_ = mimes;
  self->dragX_ = wl_fixed_to_double(x);
  self->dragY_ = wl_fixed_to_double(y);
  if (!self->dragHandler_ || !offer)
    return;
  DragEvent ev;
  ev.type = "enter";
  ev.x = self->dragX_;
  ev.y = self->dragY_;
  ev.mimes = mimes;
  // Accept only when JS wants the drag AND the offer carries a MIME
  // we handle: the accept + MOVE action is what makes the
  // compositor deliver the drop (an unaccepted offer gets no drop —
  // the source gets cancelled instead). Files win over text when
  // an offer carries both (selectDragMime); the accepted MIME is
  // the one the drop receives.
  const std::string mime = selectDragMime(mimes);
  if (self->dragHandler_(ev) && !mime.empty()) {
    wl_data_offer_accept(offer, serial, mime.c_str());
    wl_data_offer_set_actions(
        offer, WL_DATA_DEVICE_MANAGER_DND_ACTION_MOVE,
        WL_DATA_DEVICE_MANAGER_DND_ACTION_MOVE);
  }
}

void Wayland::onDataDeviceLeave(void* data, wl_data_device* device) {
  Wayland* self = static_cast<Wayland*>(data);
  (void)device;
  // The offer object dies with the drag on the compositor side
  // (Smithay drops its pending offers on leave) — clear the
  // pointer without destroying it, so a stale pointer is never
  // dereferenced.
  self->dragOffer_ = nullptr;
  self->dragOfferMimes_.clear();
  if (!self->dragHandler_)
    return;
  DragEvent ev;
  ev.type = "leave";
  ev.x = self->dragX_;
  ev.y = self->dragY_;
  self->dragHandler_(ev);
}

void Wayland::onDataDeviceMotion(void* data, wl_data_device* device,
                                 uint32_t time, wl_fixed_t x, wl_fixed_t y) {
  Wayland* self = static_cast<Wayland*>(data);
  (void)device;
  (void)time;
  if (!self->dragHandler_ || !self->dragOffer_)
    return;
  self->dragX_ = wl_fixed_to_double(x);
  self->dragY_ = wl_fixed_to_double(y);
  DragEvent ev;
  ev.type = "motion";
  ev.x = self->dragX_;
  ev.y = self->dragY_;
  self->dragHandler_(ev);
}

void Wayland::onDataDeviceDrop(void* data, wl_data_device* device) {
  Wayland* self = static_cast<Wayland*>(data);
  (void)device;
  if (!self->dragOffer_) {
    // No offer tracked (a drag we never entered) — nothing to
    // receive, and finish would be a protocol error.
    return;
  }
  const std::string mime = selectDragMime(self->dragOfferMimes_);
  if (mime.empty()) {
    // We never accepted this offer, so the compositor should not
    // have delivered a drop — but if it did, do not finish it.
    self->dragOffer_ = nullptr;
    self->dragOfferMimes_.clear();
    return;
  }
  // Bounded receive (2000 ms, 1 MiB cap): the transfer is a
  // cross-process roundtrip (target -> compositor -> source ->
  // write -> target) that runs while the guest is under load — an
  // active gesture, the harness screenshotting, a dozen host
  // processes on TCG — and 200 ms (the clipboard's window, where
  // the copy source is idle) starved the source: the drop arrived
  // with 0 files. A source that never answers still cannot stall
  // the dispatch loop beyond the bound.
  int fds[2];
  if (pipe(fds) != 0) {
    self->dragOffer_ = nullptr;
    self->dragOfferMimes_.clear();
    return;
  }
  // The receive must reach the compositor BEFORE the blocking read
  // below: this handler runs inside wl_display_dispatch, and the
  // request otherwise sits in the outgoing buffer until dispatch
  // returns — the source is never asked, the read times out, and
  // the send arrives only after the drop is already logged empty
  // (m9 job 141335361783: drop "(0 files)" at [424314], send at
  // [424403], 89 ms after the 2000 ms read gave up). Flush it out
  // now so the roundtrip starts before we wait on it.
  wl_data_offer_receive(self->dragOffer_, mime.c_str(), fds[1]);
  wl_display_flush(self->display_);
  close(fds[1]);
  std::string text = readTextFromFd(fds[0], kFileDragMaxBytes, 2000);
  close(fds[0]);
  // The accepted MIME decides the shape: a URI list parses to
  // paths (file drag), plain text rides through as the dropped text
  // (text drag, gap unit 16). The 1 MiB cap bounds both — a dragged
  // selection is far smaller, and a hostile source cannot OOM the
  // host through a drop.
  std::vector<std::string> paths;
  std::string droppedText;
  if (mime == kFileDragMime) {
    paths = parseUriList(text);
  } else {
    droppedText = text;
  }
  // Finish the offer FIRST, before JS runs: the source's drag
  // ends when the transfer is done, and the move decision (JS)
  // must not hold the protocol hostage. A refused move still
  // finishes — the files just stay where they are.
  wl_data_offer_finish(self->dragOffer_);
  self->dragOffer_ = nullptr;
  self->dragOfferMimes_.clear();
  if (mime == kFileDragMime) {
    logLine("WAYLAND file drop received (%zu files)", paths.size());
  } else {
    // The text itself is never logged (clipboard rule) — only its
    // byte count.
    logLine("WAYLAND text drop received (%zu bytes)", droppedText.size());
  }
  if (self->dragHandler_) {
    DragEvent ev;
    ev.type = "drop";
    ev.x = self->dragX_;
    ev.y = self->dragY_;
    ev.paths = paths;
    ev.text = droppedText;
    self->dragHandler_(ev);
  }
}

void Wayland::onDataDeviceSelection(void* data, wl_data_device* device,
                                    wl_data_offer* offer) {
  Wayland* self = static_cast<Wayland*>(data);
  (void)device;
  // The offer announced just before this event carries the MIME
  // list (the `offer` events precede the `selection` event). A
  // re-announced selection names the offer we already hold — the
  // cache already has its text, so there is nothing to read.
  std::vector<std::string> mimes;
  if (offer && offer == self->pendingOffer_)
    mimes = self->pendingMimes_;
  else if (offer && offer == self->dataOffer_)
    mimes = self->offerMimes_;
  if (self->pendingOffer_ && self->pendingOffer_ != offer &&
      self->pendingOffer_ != self->dataOffer_)
    wl_data_offer_destroy(self->pendingOffer_);
  self->pendingOffer_ = nullptr;
  self->pendingMimes_.clear();
  if (!offer) {
    // Selection cleared: the cache clears with it, so a paste after
    // a clear pastes nothing instead of stale text.
    if (self->dataOffer_)
      wl_data_offer_destroy(self->dataOffer_);
    self->dataOffer_ = nullptr;
    self->offerMimes_.clear();
    logLine("WAYLAND clipboard selection cleared");
    return;
  }
  if (offer == self->dataOffer_)
    return;
  if (self->dataOffer_)
    wl_data_offer_destroy(self->dataOffer_);
  self->dataOffer_ = offer;
  self->offerMimes_ = mimes;
  const std::string mime = selectTextMime(self->offerMimes_);
  if (mime.empty())
    return; // Offered nothing textual; keep the old cache.
  int fds[2];
  if (pipe(fds) != 0)
    return;
  wl_data_offer_receive(offer, mime.c_str(), fds[1]);
  close(fds[1]);
  // Bounded read (200 ms, 1 MiB cap): a source that never answers
  // cannot stall the dispatch loop.
  std::string text = readTextFromFd(fds[0], kClipboardMaxBytes, 200);
  close(fds[0]);
  self->clipboard_.set(text);
  logLine("WAYLAND clipboard selection received mime=%s", mime.c_str());
}

void Wayland::requestFrame() {
  if (framePending_ || !surface_)
    return;
  static const wl_callback_listener kFrameListener = {
      &Wayland::onFrameDoneCb};
  wl_callback* cb = wl_surface_frame(surface_);
  wl_callback_add_listener(cb, &kFrameListener, this);
  frameCallback_ = cb;
  framePending_ = true;
}

void Wayland::doPresent() {
  if (!configured_ || !surface_)
    return;
  // A maximize/unmaximize is in flight: do NOT commit. The frame is
  // not lost — havePending_ replays it once the configure is
  // processed (resize()'s flushPending, or the surface configure's).
  if (sizeChangePending_) {
    logLine("WAYLAND present deferred (size change pending)");
    havePending_ = true;
    return;
  }
  // Genesis (M12): the GPU path owns the present when it is live.
  // A failed present (lost GL context) falls through to the CPU
  // painter for this frame and every later one — the desktop never
  // goes black because the GPU did.
  if (ensureGenesis()) {
    if (genesis_->present(pendingOps_, pendingBg_, *painters_[0])) {
      havePending_ = false;
      requestFrame();
      return;
    }
    logLine("GENESIS present failed; falling back to CPU painter");
    genesis_.reset();
    genesisDead_ = true;
  }
  // Present into the back buffer unconditionally and alternate.
  // Weston never releases these SHM buffers in this guest and
  // stops sending frame callbacks after the first frames (0
  // releases, 1 frame callback across a whole M2 run), so waiting
  // for a free buffer — or for a frame callback to free one —
  // freezes the screen after two frames: the frame-free fix
  // unblocked exactly one invisible present and then re-froze.
  // Presents here are seconds apart while a repaint takes ~400ms,
  // so by the time a buffer is repainted the compositor has
  // finished with it; the residual tear risk (a paint landing in
  // the few-ms window while the compositor reads the buffer) is
  // one transient torn frame. busy_/havePending_ are kept as
  // bookkeeping (releases and frame callbacks still clear them)
  // but no longer gate presents.
  int idx = back_;
  Painter& p = *painters_[idx];
  p.beginFrame(pendingBg_);
  p.paint(pendingOps_);
  if (!buffers_[idx]) {
    static const wl_buffer_listener kBufferListener = {
        &Wayland::onBufferReleaseCb};
    wl_shm_pool* pool = wl_shm_create_pool(
        shm_, p.shmFd(), (int32_t)((size_t)p.stride() * p.height()));
    buffers_[idx] = wl_shm_pool_create_buffer(
        pool, 0, width_, height_, p.stride(), WL_SHM_FORMAT_XRGB8888);
    wl_shm_pool_destroy(pool);
    wl_proxy_set_user_data((wl_proxy*)buffers_[idx],
                           (void*)(intptr_t)idx);
    wl_buffer_add_listener(buffers_[idx], &kBufferListener, this);
  }
  wl_surface_attach(surface_, buffers_[idx], 0, 0);
  wl_surface_damage_buffer(surface_, 0, 0, width_, height_);
  wl_surface_commit(surface_);
  busy_[idx] = true;
  lastCommitted_ = idx;
  back_ = 1 - idx;
  havePending_ = false;
  requestFrame();
}

bool Wayland::ensureGenesis() {
  if (genesis_)
    return true;
  if (genesisDead_)
    return false;
  // SEVYN_GENESIS=0 forces the CPU painter (fallback boot, debugging).
  // The init script sets it from the sevyn.genesis=0 kernel flag.
  const char* env = getenv("SEVYN_GENESIS");
  if (env && strcmp(env, "0") == 0) {
    logLine("GENESIS disabled (SEVYN_GENESIS=0); using CPU painter");
    genesisDead_ = true;
    return false;
  }
  genesis_ = std::make_unique<GenesisPresenter>();
  if (!genesis_->init(display_, surface_, width_, height_)) {
    logLine("GENESIS unavailable; using CPU painter");
    genesis_.reset();
    genesisDead_ = true;
    return false;
  }
  return true;
}

void Wayland::flushPending() {
  if (havePending_)
    doPresent();
}

void Wayland::tickGenesis() {
  if (genesis_)
    genesis_->maybeLogFps();
}

void Wayland::present(const std::vector<DrawOp>& ops, uint32_t bg) {
  pendingOps_ = ops;
  pendingBg_ = bg;
  if (!configured_) {
    havePending_ = true; // first configure will flush
    return;
  }
  doPresent();
}

bool Wayland::dispatch(int timeoutMs) {
  if (!display_)
    return false;
  wl_display_flush(display_);
  int fd = wl_display_get_fd(display_);
  pollfd pfd{fd, POLLIN, 0};
  int r = poll(&pfd, 1, timeoutMs);
  if (r < 0) {
    logLine("WAYLAND dispatch poll failed (errno=%d %s)", errno,
            strerror(errno));
    return false;
  }
  if (pfd.revents & POLLIN) {
    if (wl_display_dispatch(display_) < 0) {
      logLine("WAYLAND dispatch failed (display_error=%d errno=%d %s)",
              wl_display_get_error(display_), errno, strerror(errno));
      return false;
    }
  }
  if (wl_display_dispatch_pending(display_) < 0) {
    logLine("WAYLAND dispatch_pending failed (display_error=%d errno=%d %s)",
            wl_display_get_error(display_), errno, strerror(errno));
    return false;
  }
  wl_display_flush(display_);
  return true;
}

} // namespace sevyn
