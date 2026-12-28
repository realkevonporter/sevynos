// SevynOS — Fabric <View> platform props (see sevyn-view-props.h).
#include "sevyn-view-props.h"

#include <react/renderer/components/view/HostPlatformViewTraitsInitializer.h>
#include <react/renderer/components/view/primitives.h>
#include <react/renderer/core/PropsMacros.h>
#include <react/renderer/core/propsConversions.h>
#include <yoga/YGNode.h>

namespace sevyn::fabric {

SevynViewProps::SevynViewProps(
    const facebook::react::PropsParserContext& context,
    const SevynViewProps& sourceProps,
    const facebook::react::RawProps& rawProps)
    : facebook::react::ViewProps(context, sourceProps, rawProps),
      elevation(facebook::react::convertRawProp(
          context,
          rawProps,
          "elevation",
          sourceProps.elevation,
          facebook::react::Float{})) {}

void SevynViewProps::setProp(
    const facebook::react::PropsParserContext& context,
    facebook::react::RawPropsPropNameHash hash,
    const char* propName,
    const facebook::react::RawValue& value) {
  using facebook::react::RawPropsPropNameHash;
  static auto defaults = SevynViewProps{};
  facebook::react::ViewProps::setProp(context, hash, propName, value);
  switch (hash) {
    RAW_SET_PROP_SWITCH_CASE_BASIC(elevation);
  }
}

SevynViewShadowNode::SevynViewShadowNode(
    const facebook::react::ShadowNodeFragment& fragment,
    const facebook::react::ShadowNodeFamily::Shared& family,
    facebook::react::ShadowNodeTraits traits)
    : ConcreteViewShadowNode(fragment, family, traits) {
  initialize();
}

SevynViewShadowNode::SevynViewShadowNode(
    const facebook::react::ShadowNode& sourceShadowNode,
    const facebook::react::ShadowNodeFragment& fragment)
    : ConcreteViewShadowNode(sourceShadowNode, fragment) {
  initialize();
}

// The vendored ViewShadowNode::initialize trait logic, plus:
// shadowOpacity > 0 / elevation > 0 form a view (and a stacking
// context) even when nothing else paints — a shadow-only wrapper
// (Tokrah's tab pill shadow view) must not collapse away.
void SevynViewShadowNode::initialize() noexcept {
  using namespace facebook::react;
  auto& viewProps = static_cast<const SevynViewProps&>(*props_);

  auto hasBorder = [&]() {
    for (auto edge : facebook::yoga::ordinals<facebook::yoga::Edge>()) {
      if (viewProps.yogaStyle.border(edge).isDefined()) {
        return true;
      }
    }
    return false;
  };

  const bool hasShadow =
      viewProps.shadowOpacity > 0 || viewProps.elevation > 0 ||
      !viewProps.boxShadow.empty();

  bool formsStackingContext = !viewProps.collapsable ||
      viewProps.pointerEvents == PointerEventsMode::BoxOnly ||
      viewProps.pointerEvents == PointerEventsMode::None ||
      !viewProps.nativeId.empty() || viewProps.accessible ||
      viewProps.opacity != 1.0 || viewProps.transform != Transform{} ||
      (viewProps.zIndex.has_value() &&
       viewProps.yogaStyle.positionType() != facebook::yoga::PositionType::Static) ||
      viewProps.yogaStyle.display() == facebook::yoga::Display::None ||
      viewProps.getClipsContentToBounds() || viewProps.events.bits.any() ||
      isColorMeaningful(viewProps.shadowColor) || hasShadow ||
      viewProps.accessibilityElementsHidden ||
      viewProps.accessibilityViewIsModal ||
      viewProps.importantForAccessibility != ImportantForAccessibility::Auto ||
      viewProps.removeClippedSubviews || viewProps.cursor != Cursor::Auto ||
      !viewProps.filter.empty() ||
      viewProps.mixBlendMode != BlendMode::Normal ||
      viewProps.isolation == Isolation::Isolate ||
      HostPlatformViewTraitsInitializer::formsStackingContext(viewProps) ||
      !viewProps.accessibilityOrder.empty();

  bool formsView = formsStackingContext ||
      isColorMeaningful(viewProps.backgroundColor) || hasBorder() ||
      !viewProps.testId.empty() || !viewProps.boxShadow.empty() ||
      !viewProps.backgroundImage.empty() ||
      HostPlatformViewTraitsInitializer::formsView(viewProps) ||
      viewProps.outlineWidth > 0;

  if (formsView) {
    traits_.set(ShadowNodeTraits::Trait::FormsView);
  } else {
    traits_.unset(ShadowNodeTraits::Trait::FormsView);
  }

  if (formsStackingContext) {
    traits_.set(ShadowNodeTraits::Trait::FormsStackingContext);
  } else {
    traits_.unset(ShadowNodeTraits::Trait::FormsStackingContext);
  }

  if (!viewProps.collapsableChildren) {
    traits_.set(ShadowNodeTraits::Trait::ChildrenFormStackingContext);
  } else {
    traits_.unset(ShadowNodeTraits::Trait::ChildrenFormStackingContext);
  }
}

} // namespace sevyn::fabric
