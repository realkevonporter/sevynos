// SevynOS — native ModalHostView platform layer (slice 1 of
// "replace all shims with real work", Kevon 2026-12-18).
//
// The vendored RN Modal renders RCTModalHostView and relies on the
// platform presenting it as a separate full-screen window. Two
// platform pieces were missing on SevynOS:
//   1. Layout size. ModalHostViewComponentDescriptor::adopt sets the
//      Yoga size from ModalHostViewState.screenSize, whose default
//      comes from ModalHostViewScreenSize() — the vendored
//      platform/cxx implementation returns {0,0}, so the modal and
//      its flex:1 container collapsed inside their parent (Tokrah
//      identity sheet painting inline over the feed, GF65
//      2026-12-18). SevynOS supplies the real surface size here
//      (sevyn-modal.cc defines ModalHostViewScreenSize; the host
//      CMake drops the cxx stub from rrc_modal) and registers a
//      descriptor subclass whose adopt() re-reads the CURRENT
//      surface size on every clone, so a window resize re-lays the
//      modal out instead of keeping the size from first mount.
//   2. Presentation. SevynMount treats ModalHostView as an overlay
//      root (see sevyn-mount.cc): painted after the app tree in
//      mount order (stacked modals), full-window frame (pageSheet /
//      formSheet inset), native fade/slide timing, touch blocking,
//      Escape -> onRequestClose, onShow/onDismiss.
//
// No vendored edits: this is the platform implementation Meta's
// cxx stub exists to be replaced by, plus a descriptor subclass.
#pragma once

#include <react/renderer/components/FBReactNativeSpec/Props.h>
#include <react/renderer/components/modal/ModalHostViewShadowNode.h>
#include <react/renderer/core/ConcreteComponentDescriptor.h>
#include <react/renderer/graphics/Rect.h>
#include <react/renderer/graphics/Size.h>

namespace sevyn::fabric {

// The app surface size ModalHostView layout/paint is relative to.
// One app = one FabricRuntime = one process, so a process-global
// set by the runtime constructor and resizeSurface is exact.
void setModalSurfaceSize(float width, float height);
facebook::react::Size modalSurfaceSize();

// The frame a modal with this presentation style occupies on the
// surface. fullScreen / overFullScreen: the whole surface.
// pageSheet: inset sheet (top gap + side margins on wide
// surfaces, full width on narrow ones). formSheet: centred sheet,
// capped size. The descriptor lays children out at this size; the
// mount paints/hit-tests at this origin.
facebook::react::Rect modalPresentationFrame(
    facebook::react::ModalHostViewPresentationStyle style,
    facebook::react::Size surface);

bool isModalComponentName(const char* name);

// Descriptor: the vendored ModalHostViewComponentDescriptor is
// final and its adopt() sizes from state.screenSize (stale after
// resize, 0x0 from the cxx stub), so SevynOS registers its own
// ConcreteComponentDescriptor<ModalHostViewShadowNode> whose
// adopt() sizes from the live surface + presentation style.
class SevynModalComponentDescriptor final
    : public facebook::react::ConcreteComponentDescriptor<
          facebook::react::ModalHostViewShadowNode> {
 public:
  using facebook::react::ConcreteComponentDescriptor<
      facebook::react::ModalHostViewShadowNode>::ConcreteComponentDescriptor;

  void adopt(facebook::react::ShadowNode& shadowNode) const override;
};

} // namespace sevyn::fabric
