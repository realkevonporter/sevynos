// SevynOS — icons mock entry: proves the un-stubbed @expo/vector-icons
// renders real font glyphs through the reconciler into the mock Sevyn.
// Renders the tab bar's set (Ionicons, root import) and the feed
// header's set (MaterialCommunityIcons, subpath import) as Text with
// the fontFamily the host registry resolves. The mock harness dumps
// the presented texts: they must be the PUA codepoints (home U+F382,
// mail U+F430, magnify U+F0349, fire U+F0238), NOT the stub's first
// letters (H, M, M, F). The host half — those codepoints rendering as
// filled glyphs through the registry — is proven by
// test-painter-icons.cc.
const React = require("react");
const { AppRegistry, View, Text, StyleSheet } = require("react-native");
const { Ionicons } = require("@expo/vector-icons");
const MaterialCommunityIcons =
  require("@expo/vector-icons/MaterialCommunityIcons").default;

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#111827",
    alignItems: "center",
    justifyContent: "center",
  },
  title: { color: "#ffffff", fontSize: 28 },
});

function IconsMock() {
  return React.createElement(
    View,
    { style: styles.root },
    React.createElement(Text, { style: styles.title }, "Icons mock"),
    React.createElement(Ionicons, { name: "home", size: 24, color: "#ffffff" }),
    React.createElement(Ionicons, { name: "mail", size: 24, color: "#ffffff" }),
    React.createElement(MaterialCommunityIcons, {
      name: "magnify",
      size: 24,
      color: "#ffffff",
    }),
    React.createElement(MaterialCommunityIcons, {
      name: "fire",
      size: 24,
      color: "#ffffff",
    }),
  );
}

AppRegistry.registerComponent("main", () => IconsMock);
AppRegistry.runApplication("main", {});
