// SevynOS — Babel config for the Metro path (user apps).
//
// Found by @react-native/metro-babel-transformer via the Metro
// projectRoot (the toolchain dir): the transformer `extends` this
// config for every file it transforms — the app's own TS/TSX, the
// vendored react-native JS (Flow annotations), and the toolchain
// adapters. The preset is the standard React Native 0.88 preset
// (Flow strip, JSX, TS, Hermes-safe downlevels). projectRoot is the
// toolchain dir, so the preset resolves its helpers from the
// toolchain's node_modules.
module.exports = {
  presets: [[require.resolve("@react-native/babel-preset"), { projectRoot: __dirname }]],
};
