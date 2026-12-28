"use strict";
// Metro adapters (RN P3): real DrawerLayoutAndroid /
// ProgressBarAndroid / InputAccessoryView over the vendored
// View/Text/Pressable + Keyboard + Dimensions, replacing the
// .ios UnimplementedView fallbacks. One file, named exports; the
// metro configs map each vendored tail to the matching
// rn-p3-*.js entry below.
const React = require("react");
const RN = require("react-native");
const { createP3Components } = require("./rn-p3.js");
const components = createP3Components(React, {
  View: RN.View,
  Text: RN.Text,
  Pressable: RN.Pressable,
  Keyboard: RN.Keyboard,
  Dimensions: RN.Dimensions,
});
module.exports = components;
