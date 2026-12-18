// SevynOS — native ModalHostView platform layer (see sevyn-modal.h).
#include "sevyn-modal.h"

#include <algorithm>
#include <atomic>
#include <cstring>

#include <react/renderer/components/modal/ModalHostViewShadowNode.h>
#include <react/renderer/components/modal/ModalHostViewUtils.h>
#include <yoga/YGNode.h>

namespace sevyn::fabric {
namespace {
std::atomic<float> gSurfaceWidth{0};
std::atomic<float> gSurfaceHeight{0};
} // namespace

void setModalSurfaceSize(float width, float height) {
  gSurfaceWidth.store(std::max(0.0f, width));
  gSurfaceHeight.store(std::max(0.0f, height));
}

facebook::react::Size modalSurfaceSize() {
  return facebook::react::Size{gSurfaceWidth.load(), gSurfaceHeight.load()};
}

bool isModalComponentName(const char* name) {
  return name != nullptr && std::strcmp(name, "ModalHostView") == 0;
}

facebook::react::Rect modalPresentationFrame(
    facebook::react::ModalHostViewPresentationStyle style,
    facebook::react::Size surface) {
  using Style = facebook::react::ModalHostViewPresentationStyle;
  const float w = std::max(0.0f, (float)surface.width);
  const float h = std::max(0.0f, (float)surface.height);
  switch (style) {
    case Style::PageSheet: {
      // iOS pageSheet: card inset from the top, side margins once
      // the surface is wide enough to afford them.
      const float marginX = w > 700 ? std::min(80.0f, w * 0.08f) : 0.0f;
      const float top = std::min(48.0f, h * 0.08f);
      return facebook::react::Rect{
          {marginX, top}, {std::max(0.0f, w - 2 * marginX), std::max(0.0f, h - top)}};
    }
    case Style::FormSheet: {
      const float sheetW = std::min(w, std::max(320.0f, std::min(560.0f, w * 0.9f)));
      const float sheetH = std::min(h, std::max(320.0f, std::min(640.0f, h * 0.85f)));
      return facebook::react::Rect{
          {(w - sheetW) / 2, (h - sheetH) / 2}, {sheetW, sheetH}};
    }
    case Style::FullScreen:
    case Style::OverFullScreen:
    default:
      return facebook::react::Rect{{0, 0}, {w, h}};
  }
}

void SevynModalComponentDescriptor::adopt(
    facebook::react::ShadowNode& shadowNode) const {
  auto& layoutable =
      static_cast<facebook::react::YogaLayoutableShadowNode&>(shadowNode);
  const auto* props = dynamic_cast<const facebook::react::ModalHostViewProps*>(
      shadowNode.getProps().get());
  const auto style = props != nullptr
      ? props->presentationStyle
      : facebook::react::ModalHostViewPresentationStyle::FullScreen;
  const auto frame = modalPresentationFrame(style, modalSurfaceSize());
  layoutable.setSize(frame.size);
  layoutable.setPositionType(YGPositionTypeAbsolute);
  // ConcreteComponentDescriptor::adopt (the vendored descriptor's
  // adopt would reset the size from state.screenSize — the stale
  // 0x0 this class exists to replace).
  facebook::react::ConcreteComponentDescriptor<
      facebook::react::ModalHostViewShadowNode>::adopt(shadowNode);
}

} // namespace sevyn::fabric

namespace facebook::react {

// The platform screen size for ModalHostViewState's default. The
// vendored platform/cxx stub returns {0,0}; the host CMake drops
// that TU from rrc_modal so this definition is the one linked.
Size ModalHostViewScreenSize() {
  return sevyn::fabric::modalSurfaceSize();
}

} // namespace facebook::react
