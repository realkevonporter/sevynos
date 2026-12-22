// SevynOS — minimal react-native adapter for esbuild bundles
// (stock apps + shell) that import the real @expo/vector-icons.
//
// The reconciler host components are string tags (see
// v2/apps/src/host.ts / v2/shell/src/host.ts); the vector-icons
// package only needs Text/View/TouchableHighlight to render its
// glyph Text, plus Platform/PixelRatio/processColor/NativeModules/
// StyleSheet at module scope. Fabric/Metro bundles never see this
// file — they resolve react-native to the vendored real package.
// User-app esbuild bundles use the fuller react-native.js shim.
"use strict";

module.exports = {
  View: "View",
  Text: "Text",
  Image: "Image",
  Pressable: "Pressable",
  TouchableHighlight: "Pressable",
  TouchableOpacity: "Pressable",
  ScrollView: "ScrollView",
  TextInput: "TextInput",
  Platform: {
    OS: "sevyn",
    select: (options) =>
      options && "sevyn" in options
        ? options.sevyn
        : options && "default" in options
          ? options.default
          : options && options.ios,
  },
  PixelRatio: { get: () => 1, getFontScale: () => 1 },
  processColor: (color) => color,
  NativeModules: {},
  StyleSheet: {
    create: (styles) => styles,
    flatten: (style) =>
      Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : style,
    hairlineWidth: 1,
    absoluteFillObject: {
      position: "absolute",
      left: 0,
      right: 0,
      top: 0,
      bottom: 0,
    },
  },
  Dimensions: {
    get: () => ({ width: 800, height: 500, scale: 1, fontScale: 1 }),
  },
};
