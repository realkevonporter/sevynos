// Adapter: real react-native's ScrollView is a Fabric component —
// rendering it needs B1's platform layer. Until then, the toolchain
// serves the shim's host component for this module, so `from
// 'react-native'` keeps resolving to the real package for everything
// else. Shape: a Babel-transpiled `export default` (what the real
// file exports, and what react-native's index.js reads as `.default`).
// Real module: react-native/Libraries/Components/ScrollView/ScrollView.js
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.default = require("../react-native.js").ScrollView;
