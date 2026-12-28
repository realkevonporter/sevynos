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
const char SevynDrawerLayoutComponentName[] = "AndroidDrawerLayout";
const char SevynProgressBarComponentName[] = "AndroidProgressBar";
const char SevynInputAccessoryComponentName[] = "InputAccessory";
const char SevynDebuggingOverlayComponentName[] = "DebuggingOverlay";
const char SevynVirtualViewComponentName[] = "VirtualView";
const char SevynVirtualViewExperimentalComponentName[] =
    "VirtualViewExperimental";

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
          facebook::react::SharedColor{})),
      drawerBackgroundColor(facebook::react::convertRawProp(
          context,
          rawProps,
          "drawerBackgroundColor",
          sourceProps.drawerBackgroundColor,
          facebook::react::SharedColor{})),
      statusBarBackgroundColor(facebook::react::convertRawProp(
          context,
          rawProps,
          "statusBarBackgroundColor",
          sourceProps.statusBarBackgroundColor,
          facebook::react::SharedColor{})),
      drawerPosition(facebook::react::convertRawProp(
          context, rawProps, "drawerPosition", sourceProps.drawerPosition,
          std::string{"left"})),
      drawerLockMode(facebook::react::convertRawProp(
          context, rawProps, "drawerLockMode", sourceProps.drawerLockMode,
          std::string{"unlocked"})),
      keyboardDismissMode(facebook::react::convertRawProp(
          context,
          rawProps,
          "keyboardDismissMode",
          sourceProps.keyboardDismissMode,
          std::string{"none"})),
      drawerWidth(facebook::react::convertRawProp(
          context, rawProps, "drawerWidth", sourceProps.drawerWidth, 0.0)),
      styleAttr(facebook::react::convertRawProp(
          context, rawProps, "styleAttr", sourceProps.styleAttr,
          std::string{})),
      typeAttr(facebook::react::convertRawProp(
          context, rawProps, "typeAttr", sourceProps.typeAttr,
          std::string{})),
      indeterminate(facebook::react::convertRawProp(
          context, rawProps, "indeterminate", sourceProps.indeterminate,
          true)),
      progress(facebook::react::convertRawProp(
          context, rawProps, "progress", sourceProps.progress, 0.0)),
      initialHidden(facebook::react::convertRawProp(
          context, rawProps, "initialHidden", sourceProps.initialHidden,
          false)),
      renderState(facebook::react::convertRawProp(
          context, rawProps, "renderState", sourceProps.renderState, 0)) {}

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
    RAW_SET_PROP_SWITCH_CASE_BASIC(drawerBackgroundColor);
    RAW_SET_PROP_SWITCH_CASE_BASIC(statusBarBackgroundColor);
    RAW_SET_PROP_SWITCH_CASE_BASIC(drawerPosition);
    RAW_SET_PROP_SWITCH_CASE_BASIC(drawerLockMode);
    RAW_SET_PROP_SWITCH_CASE_BASIC(keyboardDismissMode);
    RAW_SET_PROP_SWITCH_CASE_BASIC(drawerWidth);
    RAW_SET_PROP_SWITCH_CASE_BASIC(styleAttr);
    RAW_SET_PROP_SWITCH_CASE_BASIC(typeAttr);
    RAW_SET_PROP_SWITCH_CASE_BASIC(indeterminate);
    RAW_SET_PROP_SWITCH_CASE_BASIC(progress);
    RAW_SET_PROP_SWITCH_CASE_BASIC(initialHidden);
    RAW_SET_PROP_SWITCH_CASE_BASIC(renderState);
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

void SevynControlEventEmitter::onDrawerSlide(double offset) const {
  dispatchEvent("drawerSlide", [offset](facebook::jsi::Runtime& runtime) {
    facebook::jsi::Object payload(runtime);
    payload.setProperty(runtime, "offset", offset);
    return facebook::jsi::Value(std::move(payload));
  });
}

void SevynControlEventEmitter::onDrawerStateChanged(int drawerState) const {
  dispatchEvent(
      "drawerStateChanged",
      [drawerState](facebook::jsi::Runtime& runtime) {
        facebook::jsi::Object payload(runtime);
        payload.setProperty(runtime, "drawerState", drawerState);
        return facebook::jsi::Value(std::move(payload));
      });
}

void SevynControlEventEmitter::onDrawerOpen() const {
  dispatchEvent("drawerOpen");
}

void SevynControlEventEmitter::onDrawerClose() const {
  dispatchEvent("drawerClose");
}

void SevynControlEventEmitter::onVirtualViewModeChange(
    int mode,
    double targetX, double targetY, double targetW, double targetH,
    double thresholdX, double thresholdY, double thresholdW,
    double thresholdH) const {
  dispatchEvent(
      "modeChange",
      [=](facebook::jsi::Runtime& runtime) {
        auto rect = [&](double x, double y, double w, double h) {
          facebook::jsi::Object r(runtime);
          r.setProperty(runtime, "x", x);
          r.setProperty(runtime, "y", y);
          r.setProperty(runtime, "width", w);
          r.setProperty(runtime, "height", h);
          return r;
        };
        facebook::jsi::Object payload(runtime);
        payload.setProperty(runtime, "mode", mode);
        payload.setProperty(
            runtime, "targetRect", rect(targetX, targetY, targetW, targetH));
        payload.setProperty(
            runtime, "thresholdRect",
            rect(thresholdX, thresholdY, thresholdW, thresholdH));
        return facebook::jsi::Value(std::move(payload));
      });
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

void SevynInputAccessoryComponentDescriptor::adopt(
    facebook::react::ShadowNode& shadowNode) const {
  auto& layoutable =
      static_cast<facebook::react::YogaLayoutableShadowNode&>(shadowNode);
  layoutable.setPositionType(YGPositionTypeAbsolute);
  facebook::react::ConcreteComponentDescriptor<
      SevynInputAccessoryShadowNode>::adopt(shadowNode);
}

void SevynDebuggingOverlayComponentDescriptor::adopt(
    facebook::react::ShadowNode& shadowNode) const {
  auto& layoutable =
      static_cast<facebook::react::YogaLayoutableShadowNode&>(shadowNode);
  layoutable.setPositionType(YGPositionTypeAbsolute);
  facebook::react::ConcreteComponentDescriptor<
      SevynDebuggingOverlayShadowNode>::adopt(shadowNode);
}

facebook::react::Size SevynProgressBarShadowNode::measureContent(
    const facebook::react::LayoutContext& /*layoutContext*/,
    const facebook::react::LayoutConstraints& layoutConstraints) const {
  const std::string& styleAttr = getConcreteProps().styleAttr;
  facebook::react::Size intrinsic{36, 36}; // Normal / Inverse
  if (styleAttr.find("Horizontal") != std::string::npos)
    intrinsic = facebook::react::Size{200, 12};
  else if (styleAttr.find("Small") != std::string::npos)
    intrinsic = facebook::react::Size{20, 20};
  else if (styleAttr.find("Large") != std::string::npos)
    intrinsic = facebook::react::Size{48, 48};
  return layoutConstraints.clamp(intrinsic);
}

bool isDrawerLayoutComponentName(const char* name) {
  return name != nullptr &&
      std::strcmp(name, SevynDrawerLayoutComponentName) == 0;
}

bool isProgressBarComponentName(const char* name) {
  return name != nullptr &&
      std::strcmp(name, SevynProgressBarComponentName) == 0;
}

bool isInputAccessoryComponentName(const char* name) {
  return name != nullptr &&
      std::strcmp(name, SevynInputAccessoryComponentName) == 0;
}

bool isDebuggingOverlayComponentName(const char* name) {
  return name != nullptr &&
      std::strcmp(name, SevynDebuggingOverlayComponentName) == 0;
}

bool isVirtualViewComponentName(const char* name) {
  return name != nullptr &&
      (std::strcmp(name, SevynVirtualViewComponentName) == 0 ||
       std::strcmp(name, SevynVirtualViewExperimentalComponentName) == 0);
}

bool isSafeAreaViewComponentName(const char* name) {
  return name != nullptr && std::strcmp(name, "SafeAreaView") == 0;
}

} // namespace sevyn::fabric
