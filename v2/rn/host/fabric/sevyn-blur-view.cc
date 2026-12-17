// SevynOS — Fabric SevynBlurView host component (see
// sevyn-blur-view.h). Props parsing only; the mount emits the
// BackdropBlur draw op and the painters do the blurring.
#include "sevyn-blur-view.h"

#include <cstring>

#include <react/renderer/core/PropsMacros.h>
#include <react/renderer/core/propsConversions.h>

namespace sevyn::fabric {

const char SevynBlurViewComponentName[] = "SevynBlurView";

SevynBlurProps::SevynBlurProps(
    const facebook::react::PropsParserContext& context,
    const SevynBlurProps& sourceProps,
    const facebook::react::RawProps& rawProps)
    : facebook::react::ViewProps(context, sourceProps, rawProps),
      intensity(facebook::react::convertRawProp(
          context, rawProps, "intensity", sourceProps.intensity, 50.0)),
      tint(facebook::react::convertRawProp(
          context, rawProps, "tint", sourceProps.tint,
          std::string{"default"})) {}

void SevynBlurProps::setProp(
    const facebook::react::PropsParserContext& context,
    facebook::react::RawPropsPropNameHash hash,
    const char* propName,
    const facebook::react::RawValue& value) {
  using facebook::react::RawPropsPropNameHash;
  static auto defaults = SevynBlurProps{};
  facebook::react::ViewProps::setProp(context, hash, propName, value);
  switch (hash) {
    RAW_SET_PROP_SWITCH_CASE_BASIC(intensity);
    RAW_SET_PROP_SWITCH_CASE_BASIC(tint);
  }
}

bool isBlurViewComponentName(const char* name) {
  return name != nullptr &&
      std::strcmp(name, SevynBlurViewComponentName) == 0;
}

} // namespace sevyn::fabric
