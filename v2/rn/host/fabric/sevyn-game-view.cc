// SevynOS — Fabric SevynGameView host component (see
// sevyn-game-view.h). Props parsing only; the mount emits the
// GameFrame draw op and sevyn-gamed publishes the wgpu frames.
#include "sevyn-game-view.h"

#include <cstring>

#include <react/renderer/core/PropsMacros.h>
#include <react/renderer/core/propsConversions.h>

namespace sevyn::fabric {

const char SevynGameViewComponentName[] = "SevynGameView";

SevynGameProps::SevynGameProps(
    const facebook::react::PropsParserContext& context,
    const SevynGameProps& sourceProps,
    const facebook::react::RawProps& rawProps)
    : facebook::react::ViewProps(context, sourceProps, rawProps),
      surfaceId(facebook::react::convertRawProp(
          context, rawProps, "surfaceId", sourceProps.surfaceId, 1.0)) {}

void SevynGameProps::setProp(
    const facebook::react::PropsParserContext& context,
    facebook::react::RawPropsPropNameHash hash,
    const char* propName,
    const facebook::react::RawValue& value) {
  using facebook::react::RawPropsPropNameHash;
  static auto defaults = SevynGameProps{};
  facebook::react::ViewProps::setProp(context, hash, propName, value);
  switch (hash) {
    RAW_SET_PROP_SWITCH_CASE_BASIC(surfaceId);
  }
}

bool isGameViewComponentName(const char* name) {
  return name != nullptr &&
      std::strcmp(name, SevynGameViewComponentName) == 0;
}

} // namespace sevyn::fabric
