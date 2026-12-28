// SevynOS — Fabric <View> platform props (Tokrah tab bar / header
// display, GF65 2026-12-28).
//
// The vendored ViewProps is BaseViewProps: it carries the iOS
// shadow* props and zIndex, but NOT Android `elevation` (that lives
// only in the Android HostPlatformViewProps), so every elevation an
// app set was silently dropped at props parse — Tokrah's feed
// header overlay (elevation 20, no shadow*), its header pill
// (elevation 3), the tab pill wrapper and create circle
// (elevation 6) all painted flat. SevynOS is neither iOS nor
// Android: it honours both shadow systems, like the reconciler
// renderer always has. This props subclass adds `elevation` back;
// sevyn-mount.cc paints it as a shadow when no shadow*/boxShadow
// already describes one.
//
// The shadow node replicates the vendored ViewShadowNode trait
// logic (FormsView / FormsStackingContext / ChildrenFormStacking-
// Context) with two additions: a view whose only paint is a shadow
// (shadowOpacity > 0 or elevation > 0, no background/border, and
// no meaningful shadowColor to trip the vendored check) still
// forms a view — otherwise Fabric collapses it and the shadow
// never reaches the mount. No vendored edits.
#pragma once

#include <react/renderer/components/view/ConcreteViewShadowNode.h>
#include <react/renderer/components/view/ViewEventEmitter.h>
#include <react/renderer/components/view/ViewProps.h>
#include <react/renderer/components/view/ViewShadowNode.h>
#include <react/renderer/core/ConcreteComponentDescriptor.h>
#include <react/renderer/core/PropsParserContext.h>
#include <react/renderer/core/RawProps.h>
#include <react/renderer/core/RawValue.h>
#include <react/renderer/graphics/Float.h>

namespace sevyn::fabric {

class SevynViewProps final : public facebook::react::ViewProps {
 public:
  SevynViewProps() = default;
  SevynViewProps(
      const facebook::react::PropsParserContext& context,
      const SevynViewProps& sourceProps,
      const facebook::react::RawProps& rawProps);

  void setProp(
      const facebook::react::PropsParserContext& context,
      facebook::react::RawPropsPropNameHash hash,
      const char* propName,
      const facebook::react::RawValue& value);

  // Android elevation (dp): shadow depth + stacking. 0 = none.
  facebook::react::Float elevation{};
};

class SevynViewShadowNode final
    : public facebook::react::ConcreteViewShadowNode<
          facebook::react::ViewComponentName,
          SevynViewProps,
          facebook::react::ViewEventEmitter> {
 public:
  SevynViewShadowNode(
      const facebook::react::ShadowNodeFragment& fragment,
      const facebook::react::ShadowNodeFamily::Shared& family,
      facebook::react::ShadowNodeTraits traits);
  SevynViewShadowNode(
      const facebook::react::ShadowNode& sourceShadowNode,
      const facebook::react::ShadowNodeFragment& fragment);

 private:
  void initialize() noexcept;
};

using SevynViewComponentDescriptor =
    facebook::react::ConcreteComponentDescriptor<SevynViewShadowNode>;

} // namespace sevyn::fabric
