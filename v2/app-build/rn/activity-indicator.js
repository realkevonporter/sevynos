// Adapter: real react-native's ActivityIndicator is a Fabric component —
// rendering it needs the Fabric host descriptors (not built
// yet; inventory names the limit). In reconciler mode the
// toolchain serves the shim's real implementation (P1), so
// `from 'react-native'` keeps resolving to the real package
// for everything else. Shape: a Babel-transpiled
// `export default` (what the real file exports, and what
// react-native's index.js reads as `.default`).
// Real module: react-native/Libraries/Components/ActivityIndicator/ActivityIndicator.js
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.default = require("../react-native.js").ActivityIndicator;
