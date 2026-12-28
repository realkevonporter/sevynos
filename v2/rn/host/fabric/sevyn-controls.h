// SevynOS — Fabric descriptors for the RN core controls:
// Switch / AndroidSwitch, ActivityIndicatorView,
// PullToRefreshView / AndroidSwipeRefreshLayout, and (Track F)
// AndroidDrawerLayout, AndroidProgressBar, InputAccessory,
// DebuggingOverlay, VirtualView / VirtualViewExperimental.
// SafeAreaView's descriptor is the vendored one; its insets are
// applied in the mount (sevyn-mount.cc).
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
#include <react/renderer/core/LayoutConstraints.h>
#include <react/renderer/core/LayoutContext.h>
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
extern const char SevynDrawerLayoutComponentName[]; // "AndroidDrawerLayout"
extern const char SevynProgressBarComponentName[]; // "AndroidProgressBar"
extern const char SevynInputAccessoryComponentName[]; // "InputAccessory"
extern const char SevynDebuggingOverlayComponentName[];
extern const char SevynVirtualViewComponentName[]; // "VirtualView"
extern const char SevynVirtualViewExperimentalComponentName[];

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

  // AndroidDrawerLayout.
  facebook::react::SharedColor drawerBackgroundColor{};
  facebook::react::SharedColor statusBarBackgroundColor{};
  std::string drawerPosition = "left"; // left | right
  std::string drawerLockMode = "unlocked";
  std::string keyboardDismissMode = "none";
  double drawerWidth = 0; // 0 = nav child frame / default

  // AndroidProgressBar.
  std::string styleAttr; // Normal|Small|Large|Inverse|Horizontal|...
  std::string typeAttr;
  bool indeterminate = true;
  double progress = 0; // 0..1 determinate

  // VirtualView.
  bool initialHidden = false;
  int renderState = 0; // 0 unknown, 1 rendered, 2 none
};

class SevynControlEventEmitter final
    : public facebook::react::ViewEventEmitter {
 public:
  using facebook::react::ViewEventEmitter::ViewEventEmitter;

  // Switch onChange (bubbling): {value, target}.
  void onSwitchChange(bool value, int target) const;
  // RefreshControl onRefresh (direct).
  void onRefresh() const;
  // AndroidDrawerLayout direct events.
  void onDrawerSlide(double offset) const;
  void onDrawerStateChanged(int drawerState) const;
  void onDrawerOpen() const;
  void onDrawerClose() const;
  // VirtualView onModeChange (direct): {mode, targetRect,
  // thresholdRect} — rects relative to the surface (the nearest
  // scroll container on SevynOS is the surface for mode purposes;
  // the mount computes visibility against it).
  void onVirtualViewModeChange(
      int mode,
      double targetX, double targetY, double targetW, double targetH,
      double thresholdX, double thresholdY, double thresholdW,
      double thresholdH) const;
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
using SevynDrawerLayoutShadowNode =
    SevynControlShadowNode<SevynDrawerLayoutComponentName>;
// AndroidProgressBar carries an intrinsic size (the platform
// measure the vendored AndroidProgressBarShadowNode delegates to
// its measurements manager): Horizontal 200x12, circular
// Small 20 / Normal+Inverse 36 / Large 48 — the same sizes the
// shim ProgressBarAndroid lays out. Measurable (not a pinned
// setSize) so an explicit style width/height or flex still wins
// over the intrinsic size, per Yoga measure semantics.
class SevynProgressBarShadowNode final
    : public facebook::react::ConcreteViewShadowNode<
          SevynProgressBarComponentName,
          SevynControlProps,
          SevynControlEventEmitter,
          facebook::react::StateData> {
 public:
  using facebook::react::ConcreteViewShadowNode<
      SevynProgressBarComponentName,
      SevynControlProps,
      SevynControlEventEmitter,
      facebook::react::StateData>::ConcreteViewShadowNode;

  static facebook::react::ShadowNodeTraits BaseTraits() {
    auto traits = facebook::react::ConcreteViewShadowNode<
        SevynProgressBarComponentName,
        SevynControlProps,
        SevynControlEventEmitter,
        facebook::react::StateData>::BaseTraits();
    traits.set(facebook::react::ShadowNodeTraits::Trait::LeafYogaNode);
    traits.set(
        facebook::react::ShadowNodeTraits::Trait::MeasurableYogaNode);
    return traits;
  }

  facebook::react::Size measureContent(
      const facebook::react::LayoutContext& layoutContext,
      const facebook::react::LayoutConstraints& layoutConstraints)
      const override;
};
using SevynInputAccessoryShadowNode =
    SevynControlShadowNode<SevynInputAccessoryComponentName>;
using SevynDebuggingOverlayShadowNode =
    SevynControlShadowNode<SevynDebuggingOverlayComponentName>;
using SevynVirtualViewShadowNode =
    SevynControlShadowNode<SevynVirtualViewComponentName>;
using SevynVirtualViewExperimentalShadowNode =
    SevynControlShadowNode<SevynVirtualViewExperimentalComponentName>;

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

using SevynDrawerLayoutComponentDescriptor =
    facebook::react::ConcreteComponentDescriptor<
        SevynDrawerLayoutShadowNode>;
using SevynProgressBarComponentDescriptor =
    facebook::react::ConcreteComponentDescriptor<
        SevynProgressBarShadowNode>;
using SevynVirtualViewComponentDescriptor =
    facebook::react::ConcreteComponentDescriptor<
        SevynVirtualViewShadowNode>;
using SevynVirtualViewExperimentalComponentDescriptor =
    facebook::react::ConcreteComponentDescriptor<
        SevynVirtualViewExperimentalShadowNode>;

// InputAccessory / DebuggingOverlay descriptors: adopt() makes
// them absolute so they never displace layout content (the iOS
// accessory floats above the keyboard; the overlay floats above
// the app). The mount paints their children / highlight rects.
class SevynInputAccessoryComponentDescriptor final
    : public facebook::react::ConcreteComponentDescriptor<
          SevynInputAccessoryShadowNode> {
 public:
  using facebook::react::ConcreteComponentDescriptor<
      SevynInputAccessoryShadowNode>::ConcreteComponentDescriptor;
  void adopt(facebook::react::ShadowNode& shadowNode) const override;
};

class SevynDebuggingOverlayComponentDescriptor final
    : public facebook::react::ConcreteComponentDescriptor<
          SevynDebuggingOverlayShadowNode> {
 public:
  using facebook::react::ConcreteComponentDescriptor<
      SevynDebuggingOverlayShadowNode>::ConcreteComponentDescriptor;
  void adopt(facebook::react::ShadowNode& shadowNode) const override;
};

bool isSwitchComponentName(const char* name);
bool isActivityIndicatorComponentName(const char* name);
bool isRefreshControlComponentName(const char* name);
bool isDrawerLayoutComponentName(const char* name);
bool isProgressBarComponentName(const char* name);
bool isInputAccessoryComponentName(const char* name);
bool isDebuggingOverlayComponentName(const char* name);
bool isVirtualViewComponentName(const char* name);
bool isSafeAreaViewComponentName(const char* name);

} // namespace sevyn::fabric
