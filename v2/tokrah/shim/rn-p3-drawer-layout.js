"use strict";
// Metro adapter (RN P3): real DrawerLayoutAndroid, replacing the vendored .ios
// UnimplementedView fallback. Implementation in rn-p3.js via
// rn-p3-components.js.
const components = require("./rn-p3-components.js");
module.exports = components.DrawerLayoutAndroid;
module.exports.default = components.DrawerLayoutAndroid;
Object.defineProperty(module.exports, "__esModule", { value: true });
