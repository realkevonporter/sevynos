// SevynOS — Fabric SevynBlurView host component (expo-blur).
//
// BlurView was a transparent plain View in the shim, so Tokrah's
// Crew privacy veil painted nothing and blurred posts stayed
// fully readable on SevynOS. This is the real surface: a
// SevynOS descriptor (the SevynMapView pattern — ConcreteView
// shadow node, SevynOS props, no vendored edits) whose mount
// branch emits a DrawOp::Kind::BackdropBlur; both painters blur
// the already-painted backdrop under the rect and mix the tint
// over it. Children recurse after the blur op, so frosted chrome
// (call dock, rails) keeps its content sharp over the blur.
//
// Component name: "SevynBlurView" — JS uiViewClassName ==
// registry name. Props: intensity (expo-blur 0..100) and tint
// ("light" | "dark" | "default" | system variants), parsed
// SevynOS-side; the mount maps them to blur radius + tint colour.
#pragma once

#include <string>

#include <react/renderer/components/view/ConcreteViewShadowNode.h>
#include <react/renderer/components/view/ViewEventEmitter.h>
#include <react/renderer/components/view/ViewProps.h>
#include <react/renderer/core/ConcreteComponentDescriptor.h>
#include <react/renderer/core/PropsParserContext.h>
#include <react/renderer/core/RawProps.h>
#include <react/renderer/core/RawValue.h>
#include <react/renderer/core/StateData.h>

namespace sevyn::fabric {

extern const char SevynBlurViewComponentName[];

class SevynBlurProps final : public facebook::react::ViewProps {
 public:
  SevynBlurProps() = default;
  SevynBlurProps(
      const facebook::react::PropsParserContext& context,
      const SevynBlurProps& sourceProps,
      const facebook::react::RawProps& rawProps);

  // RN 0.88.1 Props::setProp is non-virtual; declare our own and
  // chain to ViewProps first (the SevynMapProps pattern).
  void setProp(
      const facebook::react::PropsParserContext& context,
      facebook::react::RawPropsPropNameHash hash,
      const char* propName,
      const facebook::react::RawValue& value);

  // expo-blur intensity 0..100 (default 50 in the JS shim when
  // the app omits it, matching expo-blur's default).
  double intensity = 50.0;
  // expo-blur tint: light / dark / default / system* variants.
  std::string tint = "default";
};

class SevynBlurShadowNode final
    : public facebook::react::ConcreteViewShadowNode<
          SevynBlurViewComponentName,
          SevynBlurProps,
          facebook::react::ViewEventEmitter,
          facebook::react::StateData> {
 public:
  using ConcreteViewShadowNode::ConcreteViewShadowNode;
};

using SevynBlurComponentDescriptor =
    facebook::react::ConcreteComponentDescriptor<SevynBlurShadowNode>;

bool isBlurViewComponentName(const char* name);

} // namespace sevyn::fabric
