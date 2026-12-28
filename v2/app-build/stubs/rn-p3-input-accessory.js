"use strict";
// Metro adapter (RN P3): real InputAccessoryView, replacing the vendored .ios
// UnimplementedView fallback. Implementation in rn-p3.js via
// rn-p3-components.js.
const components = require("./rn-p3-components.js");
module.exports = components.InputAccessoryView;
module.exports.default = components.InputAccessoryView;
Object.defineProperty(module.exports, "__esModule", { value: true });
