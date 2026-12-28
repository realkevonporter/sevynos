"use strict";
// Metro adapter (RN P3): replaces vendored PermissionsAndroid.js,
// whose Platform.OS !== 'android' guard resolves false for every
// permission on SevynOS (platform 'ios' bundle) even when the
// manifest grants it. Real manifest-grant mapping; see rn-p3.js.
const { createPermissionsAndroid } = require("./rn-p3.js");
const PermissionsAndroid = createPermissionsAndroid();
module.exports = PermissionsAndroid;
module.exports.default = PermissionsAndroid;
Object.defineProperty(module.exports, "__esModule", { value: true });
