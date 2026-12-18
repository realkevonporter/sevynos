// SevynOS — react-native Modal substitute (Fabric + reconciler).
//
// Vendored RN Modal renders RCTModalHostView (position:absolute, no
// size) and relies on the native platform presenting it as a
// separate full-screen window. The SevynOS Fabric mount treats it
// as a generic view, so its frame collapses inside its parent
// (Tokrah mounts IdentitySwitcherModal inside the header) and the
// sheet children overflow-paint inline over the feed — GF65
// 2026-12-18: identity sheet avatars stacked down the left edge,
// no dim, no bottom anchor, no slide.
//
// This substitute renders a real overlay in-tree: absolute,
// explicit window width/height, topmost zIndex, transparent when
// asked. Children keep their own backdrop/sheet layout (flex-end
// bottom sheet, dim, rows). animationType fade/slide animate
// opacity / translateY through Animated (painted by the host
// opacity/transform path, PR #668); closing keeps the overlay
// mounted until the exit animation finishes so dismiss slides
// down instead of vanishing. onShow/onDismiss fire like RN.
const React = require("react");
const { View, Animated, Dimensions } = require("react-native");

function Modal(props) {
  const visible = !!(props && props.visible);
  const animationType = (props && props.animationType) || "none";
  const win = Dimensions.get("window");
  const [mounted, setMounted] = React.useState(visible);
  const progress = React.useRef(new Animated.Value(visible ? 0 : 0)).current;
  const wasVisible = React.useRef(false);

  React.useEffect(() => {
    if (visible) {
      setMounted(true);
      progress.setValue(0);
      const anim = Animated.timing(progress, {
        toValue: 1,
        duration: animationType === "none" ? 0 : 260,
        useNativeDriver: true,
      });
      anim.start(() => {
        if (props && props.onShow) props.onShow();
      });
      wasVisible.current = true;
      return () => anim.stop && anim.stop();
    }
    if (wasVisible.current) {
      wasVisible.current = false;
      const anim = Animated.timing(progress, {
        toValue: 0,
        duration: animationType === "none" ? 0 : 220,
        useNativeDriver: true,
      });
      anim.start(({ finished }) => {
        if (finished) {
          setMounted(false);
          if (props && props.onDismiss) props.onDismiss();
        }
      });
      return () => anim.stop && anim.stop();
    }
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  if (!mounted && !visible) return null;

  const animatedStyle =
    animationType === "slide"
      ? {
          opacity: progress,
          transform: [
            {
              translateY: progress.interpolate({
                inputRange: [0, 1],
                outputRange: [win.height, 0],
              }),
            },
          ],
        }
      : animationType === "fade"
        ? { opacity: progress }
        : null;

  const backgroundColor =
    props && props.transparent
      ? "transparent"
      : props && props.backdropColor != null
        ? props.backdropColor
        : "#ffffff";

  return React.createElement(
    Animated.View,
    {
      style: [
        {
          position: "absolute",
          left: 0,
          top: 0,
          width: win.width,
          height: win.height,
          zIndex: 9999,
          elevation: 9999,
          backgroundColor,
        },
        animatedStyle,
        props && props.style,
      ],
      pointerEvents: "auto",
    },
    React.createElement(
      View,
      { style: { flex: 1 }, collapsable: false },
      props && props.children,
    ),
  );
}

module.exports = Modal;
module.exports.default = Modal;
Object.defineProperty(module.exports, "__esModule", { value: true });
