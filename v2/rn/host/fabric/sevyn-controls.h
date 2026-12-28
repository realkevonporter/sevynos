// SevynOS — Fabric descriptors for the RN core controls:
// Switch / AndroidSwitch, ActivityIndicatorView, and
// PullToRefreshView / AndroidSwipeRefreshLayout.
//
// Metro builds Fabric bundles with platform "ios", so the vendored
// JS renders Switch (src/private/components/switch/specs/
// SwitchNativeComponent.js, codegen name "Switch"),
// ActivityIndicatorView, and PullToRefreshView. The Android names
// are registered too (same props/emitter/paint) so an
// android-platform bundle resolves instead of hitting the
// unimplemented-view fallback — registering an alias is cheap and
// the paint/interaction code is shared.
//
// These were the last core components with no Fabric descriptor:
// they mounted as empty boxes (no paint, no toggle, no refresh).
// The SevynBlurView pattern applies: ConcreteViewShadowNode,
// SevynOS props parsed from RawProps (the vendored codegen props
// for these components are interfaceOnly — no C++ is generated for
// them in FBReactNativeSpec, so the platform owns the props, as
// iOS/Android do), a SevynOS event emitter, mount paint in
// sevyn-mount.cc, and host-side native state (the switch's native
// value, the refresh control's native refreshing flag) in the
// mount, exactly like a TextInput session owns edited text.
//
// Events (vendored specs):
//   Switch/AndroidSwitch onChange — bubbling, {value, target}.
//   PullToRefresh/AndroidSwipe onRefresh — direct, {} payload.
// Commands (routed in sevyn-fabric.cc):
//   setValue / setNativeValue (Switch), setNativeRefreshing.
#pragma once

#include <string>
#include <vector>

#include <react/renderer/components/view/ConcreteViewShadowNode.h>
#include <react/renderer/components/view/ViewEventEmitter.h>
#include <react/renderer/components/view/ViewProps.h>
#include <react/renderer/core/ConcreteComponentDescriptor.h>
#include <react/renderer/core/PropsParserContext.h>
#include <react/renderer/core/RawProps.h>
#include <react/renderer/core/RawValue.h>
#include <react/renderer/core/StateData.h>
#include <react/renderer/graphics/Color.h>

namespace sevyn::fabric {

extern const char SevynSwitchComponentName[]; // "Switch"
extern const char SevynAndroidSwitchComponentName[]; // "AndroidSwitch"
extern const char SevynActivityIndicatorComponentName[];
extern const char SevynPullToRefreshComponentName[];
extern const char SevynAndroidSwipeRefreshComponentName[];

// Union of the three components' props (each node only receives
// its own spec's props; the rest stay at defaults). One props
// class keeps the mount paint and the descriptor aliases simple.
class SevynControlProps final : public facebook::react::ViewProps {
 public:
  SevynControlProps() = default;
  SevynControlProps(
      const facebook::react::PropsParserContext& context,
      const SevynControlProps& sourceProps,
      const facebook::react::RawProps& rawProps);

  void setProp(
      const facebook::react::PropsParserContext& context,
      facebook::react::RawPropsPropNameHash hash,
      const char* propName,
      const facebook::react::RawValue& value);

  // Switch / AndroidSwitch.
  bool disabled = false;
  bool enabled = true; // AndroidSwitch
  bool switchValue = false; // prop "value" (field renamed: the setProp macro uses a local named value)
  bool on = false; // AndroidSwitch spelling of value
  facebook::react::SharedColor tintColor{}; // off track (iOS) / refresh tint
  facebook::react::SharedColor onTintColor{}; // on track (iOS)
  facebook::react::SharedColor thumbTintColor{};
  facebook::react::SharedColor thumbColor{};
  facebook::react::SharedColor trackColorForFalse{};
  facebook::react::SharedColor trackColorForTrue{};
  facebook::react::SharedColor trackTintColor{}; // AndroidSwitch

  // ActivityIndicatorView.
  bool hidesWhenStopped = true;
  bool animating = true;
  facebook::react::SharedColor color{};
  std::string size = "small"; // small | large (numeric size is style)

  // PullToRefreshView / AndroidSwipeRefreshLayout.
  facebook::react::SharedColor titleColor{};
  std::string title;
  double progressViewOffset = 0;
  bool refreshing = false;
  // AndroidSwipeRefreshLayout.
  std::vector<facebook::react::SharedColor> colors;
  facebook::react::SharedColor progressBackgroundColor{};
};

class SevynControlEventEmitter final
    : public facebook::react::ViewEventEmitter {
 public:
  using facebook::react::ViewEventEmitter::ViewEventEmitter;

  // Switch onChange (bubbling): {value, target}.
  void onSwitchChange(bool value, int target) const;
  // RefreshControl onRefresh (direct).
  void onRefresh() const;
};

template <const char* Name>
class SevynControlShadowNode final
    : public facebook::react::ConcreteViewShadowNode<
          Name,
          SevynControlProps,
          SevynControlEventEmitter,
          facebook::react::StateData> {
 public:
  using facebook::react::ConcreteViewShadowNode<
      Name,
      SevynControlProps,
      SevynControlEventEmitter,
      facebook::react::StateData>::ConcreteViewShadowNode;
};

using SevynSwitchShadowNode =
    SevynControlShadowNode<SevynSwitchComponentName>;
using SevynAndroidSwitchShadowNode =
    SevynControlShadowNode<SevynAndroidSwitchComponentName>;
using SevynActivityIndicatorShadowNode =
    SevynControlShadowNode<SevynActivityIndicatorComponentName>;
using SevynPullToRefreshShadowNode =
    SevynControlShadowNode<SevynPullToRefreshComponentName>;
using SevynAndroidSwipeRefreshShadowNode =
    SevynControlShadowNode<SevynAndroidSwipeRefreshComponentName>;

// Switch descriptor: adopt() pins the iOS intrinsic size (51x31)
// — the JS sets no width/height, so a plain Yoga leaf would lay
// out 0x0, invisible and untappable. A style transform is how RN
// scales a Switch; the intrinsic size is the platform's, as on
// iOS. AndroidSwitch pins 52x32 the same way.
class SevynSwitchComponentDescriptor final
    : public facebook::react::ConcreteComponentDescriptor<
          SevynSwitchShadowNode> {
 public:
  using facebook::react::ConcreteComponentDescriptor<
      SevynSwitchShadowNode>::ConcreteComponentDescriptor;
  void adopt(facebook::react::ShadowNode& shadowNode) const override;
};

class SevynAndroidSwitchComponentDescriptor final
    : public facebook::react::ConcreteComponentDescriptor<
          SevynAndroidSwitchShadowNode> {
 public:
  using facebook::react::ConcreteComponentDescriptor<
      SevynAndroidSwitchShadowNode>::ConcreteComponentDescriptor;
  void adopt(facebook::react::ShadowNode& shadowNode) const override;
};

using SevynActivityIndicatorComponentDescriptor =
    facebook::react::ConcreteComponentDescriptor<
        SevynActivityIndicatorShadowNode>;

// PullToRefreshView descriptor: adopt() makes it absolute so it
// never displaces the ScrollView content it sits beside (iOS
// UIRefreshControl is not in the layout either). The mount paints
// its header over the ScrollView's top edge.
class SevynPullToRefreshComponentDescriptor final
    : public facebook::react::ConcreteComponentDescriptor<
          SevynPullToRefreshShadowNode> {
 public:
  using facebook::react::ConcreteComponentDescriptor<
      SevynPullToRefreshShadowNode>::ConcreteComponentDescriptor;
  void adopt(facebook::react::ShadowNode& shadowNode) const override;
};

using SevynAndroidSwipeRefreshComponentDescriptor =
    facebook::react::ConcreteComponentDescriptor<
        SevynAndroidSwipeRefreshShadowNode>;

bool isSwitchComponentName(const char* name);
bool isActivityIndicatorComponentName(const char* name);
bool isRefreshControlComponentName(const char* name);

} // namespace sevyn::fabric
