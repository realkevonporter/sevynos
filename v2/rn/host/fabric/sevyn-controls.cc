// SevynOS — Fabric core-control descriptors (see
// sevyn-controls.h). Props parsing, events, and the intrinsic-
// size / absolute-position adopt()s; paint + interaction live in
// sevyn-mount.cc, tap/command routing in sevyn-fabric.cc.
#include "sevyn-controls.h"

#include <cstring>

#include <react/renderer/components/view/YogaLayoutableShadowNode.h>
#include <react/renderer/core/PropsMacros.h>
#include <react/renderer/core/propsConversions.h>
#include <yoga/YGNode.h>

namespace sevyn::fabric {

const char SevynSwitchComponentName[] = "Switch";
const char SevynAndroidSwitchComponentName[] = "AndroidSwitch";
const char SevynActivityIndicatorComponentName[] = "ActivityIndicatorView";
const char SevynPullToRefreshComponentName[] = "PullToRefreshView";
const char SevynAndroidSwipeRefreshComponentName[] =
    "AndroidSwipeRefreshLayout";

SevynControlProps::SevynControlProps(
    const facebook::react::PropsParserContext& context,
    const SevynControlProps& sourceProps,
    const facebook::react::RawProps& rawProps)
    : facebook::react::ViewProps(context, sourceProps, rawProps),
      disabled(facebook::react::convertRawProp(
          context, rawProps, "disabled", sourceProps.disabled, false)),
      enabled(facebook::react::convertRawProp(
          context, rawProps, "enabled", sourceProps.enabled, true)),
      switchValue(facebook::react::convertRawProp(
          context, rawProps, "value", sourceProps.switchValue, false)),
      on(facebook::react::convertRawProp(
          context, rawProps, "on", sourceProps.on, false)),
      tintColor(facebook::react::convertRawProp(
          context, rawProps, "tintColor", sourceProps.tintColor,
          facebook::react::SharedColor{})),
      onTintColor(facebook::react::convertRawProp(
          context, rawProps, "onTintColor", sourceProps.onTintColor,
          facebook::react::SharedColor{})),
      thumbTintColor(facebook::react::convertRawProp(
          context, rawProps, "thumbTintColor", sourceProps.thumbTintColor,
          facebook::react::SharedColor{})),
      thumbColor(facebook::react::convertRawProp(
          context, rawProps, "thumbColor", sourceProps.thumbColor,
          facebook::react::SharedColor{})),
      trackColorForFalse(facebook::react::convertRawProp(
          context,
          rawProps,
          "trackColorForFalse",
          sourceProps.trackColorForFalse,
          facebook::react::SharedColor{})),
      trackColorForTrue(facebook::react::convertRawProp(
          context,
          rawProps,
          "trackColorForTrue",
          sourceProps.trackColorForTrue,
          facebook::react::SharedColor{})),
      trackTintColor(facebook::react::convertRawProp(
          context, rawProps, "trackTintColor", sourceProps.trackTintColor,
          facebook::react::SharedColor{})),
      hidesWhenStopped(facebook::react::convertRawProp(
          context,
          rawProps,
          "hidesWhenStopped",
          sourceProps.hidesWhenStopped,
          true)),
      animating(facebook::react::convertRawProp(
          context, rawProps, "animating", sourceProps.animating, true)),
      color(facebook::react::convertRawProp(
          context, rawProps, "color", sourceProps.color,
          facebook::react::SharedColor{})),
      size(facebook::react::convertRawProp(
          context, rawProps, "size", sourceProps.size,
          std::string{"small"})),
      titleColor(facebook::react::convertRawProp(
          context, rawProps, "titleColor", sourceProps.titleColor,
          facebook::react::SharedColor{})),
      title(facebook::react::convertRawProp(
          context, rawProps, "title", sourceProps.title, std::string{})),
      progressViewOffset(facebook::react::convertRawProp(
          context,
          rawProps,
          "progressViewOffset",
          sourceProps.progressViewOffset,
          0.0)),
      refreshing(facebook::react::convertRawProp(
          context, rawProps, "refreshing", sourceProps.refreshing, false)),
      colors(facebook::react::convertRawProp(
          context, rawProps, "colors", sourceProps.colors,
          std::vector<facebook::react::SharedColor>{})),
      progressBackgroundColor(facebook::react::convertRawProp(
          context,
          rawProps,
          "progressBackgroundColor",
          sourceProps.progressBackgroundColor,
          facebook::react::SharedColor{})) {}

void SevynControlProps::setProp(
    const facebook::react::PropsParserContext& context,
    facebook::react::RawPropsPropNameHash hash,
    const char* propName,
    const facebook::react::RawValue& value) {
  using facebook::react::RawPropsPropNameHash;
  static auto defaults = SevynControlProps{};
  facebook::react::ViewProps::setProp(context, hash, propName, value);
  switch (hash) {
    RAW_SET_PROP_SWITCH_CASE_BASIC(disabled);
    RAW_SET_PROP_SWITCH_CASE_BASIC(enabled);
    RAW_SET_PROP_SWITCH_CASE(switchValue, "value");
    RAW_SET_PROP_SWITCH_CASE_BASIC(on);
    RAW_SET_PROP_SWITCH_CASE_BASIC(tintColor);
    RAW_SET_PROP_SWITCH_CASE_BASIC(onTintColor);
    RAW_SET_PROP_SWITCH_CASE_BASIC(thumbTintColor);
    RAW_SET_PROP_SWITCH_CASE_BASIC(thumbColor);
    RAW_SET_PROP_SWITCH_CASE_BASIC(trackColorForFalse);
    RAW_SET_PROP_SWITCH_CASE_BASIC(trackColorForTrue);
    RAW_SET_PROP_SWITCH_CASE_BASIC(trackTintColor);
    RAW_SET_PROP_SWITCH_CASE_BASIC(hidesWhenStopped);
    RAW_SET_PROP_SWITCH_CASE_BASIC(animating);
    RAW_SET_PROP_SWITCH_CASE_BASIC(color);
    RAW_SET_PROP_SWITCH_CASE_BASIC(size);
    RAW_SET_PROP_SWITCH_CASE_BASIC(titleColor);
    RAW_SET_PROP_SWITCH_CASE_BASIC(title);
    RAW_SET_PROP_SWITCH_CASE_BASIC(progressViewOffset);
    RAW_SET_PROP_SWITCH_CASE_BASIC(refreshing);
    RAW_SET_PROP_SWITCH_CASE_BASIC(colors);
    RAW_SET_PROP_SWITCH_CASE_BASIC(progressBackgroundColor);
  }
}

void SevynControlEventEmitter::onSwitchChange(bool value, int target) const {
  dispatchEvent(
      "change",
      [value, target](facebook::jsi::Runtime& runtime) {
        facebook::jsi::Object payload(runtime);
        payload.setProperty(runtime, "value", value);
        payload.setProperty(runtime, "target", target);
        return facebook::jsi::Value(std::move(payload));
      });
}

void SevynControlEventEmitter::onRefresh() const {
  dispatchEvent("refresh");
}

void SevynSwitchComponentDescriptor::adopt(
    facebook::react::ShadowNode& shadowNode) const {
  auto& layoutable =
      static_cast<facebook::react::YogaLayoutableShadowNode&>(shadowNode);
  layoutable.setSize(facebook::react::Size{51, 31});
  facebook::react::ConcreteComponentDescriptor<
      SevynSwitchShadowNode>::adopt(shadowNode);
}

void SevynAndroidSwitchComponentDescriptor::adopt(
    facebook::react::ShadowNode& shadowNode) const {
  auto& layoutable =
      static_cast<facebook::react::YogaLayoutableShadowNode&>(shadowNode);
  layoutable.setSize(facebook::react::Size{52, 32});
  facebook::react::ConcreteComponentDescriptor<
      SevynAndroidSwitchShadowNode>::adopt(shadowNode);
}

void SevynPullToRefreshComponentDescriptor::adopt(
    facebook::react::ShadowNode& shadowNode) const {
  auto& layoutable =
      static_cast<facebook::react::YogaLayoutableShadowNode&>(shadowNode);
  layoutable.setPositionType(YGPositionTypeAbsolute);
  facebook::react::ConcreteComponentDescriptor<
      SevynPullToRefreshShadowNode>::adopt(shadowNode);
}

bool isSwitchComponentName(const char* name) {
  return name != nullptr &&
      (std::strcmp(name, SevynSwitchComponentName) == 0 ||
       std::strcmp(name, SevynAndroidSwitchComponentName) == 0);
}

bool isActivityIndicatorComponentName(const char* name) {
  return name != nullptr &&
      std::strcmp(name, SevynActivityIndicatorComponentName) == 0;
}

bool isRefreshControlComponentName(const char* name) {
  return name != nullptr &&
      (std::strcmp(name, SevynPullToRefreshComponentName) == 0 ||
       std::strcmp(name, SevynAndroidSwipeRefreshComponentName) == 0);
}

} // namespace sevyn::fabric
