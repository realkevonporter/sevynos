// SevynOS — Fabric SevynGameView host component (engine slice 2).
//
// The native game surface: a SevynOS descriptor (the
// SevynBlurView/SevynMapView pattern — ConcreteView shadow node,
// SevynOS props, no vendored edits) whose mount branch emits a
// DrawOp::Kind::GameFrame naming the /sevyn-game-<surfaceId>
// SHM segment sevyn-gamed publishes wgpu-rendered frames into.
// Both painters composite the segment at paint time (the
// MapFrame/WebFrame shape); children recurse after the frame
// op, so HUD chrome paints over the game. No session object:
// the surface id is the prop, the daemon owns the segment.
//
// Component name: "SevynGameView" — JS uiViewClassName ==
// registry name. Props: surfaceId (1..4, default 1). The app
// feeds frames via Sevyn.gameRender(surfaceId, drawListJson)
// under the "game" manifest permission; mounting the view
// alone paints the placeholder background until the first
// wgpu frame lands.
#pragma once

#include <react/renderer/components/view/ConcreteViewShadowNode.h>
#include <react/renderer/components/view/ViewEventEmitter.h>
#include <react/renderer/components/view/ViewProps.h>
#include <react/renderer/core/ConcreteComponentDescriptor.h>
#include <react/renderer/core/PropsParserContext.h>
#include <react/renderer/core/RawProps.h>
#include <react/renderer/core/RawValue.h>
#include <react/renderer/core/StateData.h>

namespace sevyn::fabric {

extern const char SevynGameViewComponentName[];

class SevynGameProps final : public facebook::react::ViewProps {
 public:
  SevynGameProps() = default;
  SevynGameProps(
      const facebook::react::PropsParserContext& context,
      const SevynGameProps& sourceProps,
      const facebook::react::RawProps& rawProps);

  // RN 0.88.1 Props::setProp is non-virtual; declare our own and
  // chain to ViewProps first (the SevynBlurProps pattern).
  void setProp(
      const facebook::react::PropsParserContext& context,
      facebook::react::RawPropsPropNameHash hash,
      const char* propName,
      const facebook::react::RawValue& value);

  // Game surface id 1..4 (/sevyn-game-<id>); clamped in mount.
  double surfaceId = 1.0;
};

class SevynGameShadowNode final
    : public facebook::react::ConcreteViewShadowNode<
          SevynGameViewComponentName,
          SevynGameProps,
          facebook::react::ViewEventEmitter,
          facebook::react::StateData> {
 public:
  using ConcreteViewShadowNode::ConcreteViewShadowNode;
};

using SevynGameComponentDescriptor =
    facebook::react::ConcreteComponentDescriptor<SevynGameShadowNode>;

bool isGameViewComponentName(const char* name);

} // namespace sevyn::fabric
