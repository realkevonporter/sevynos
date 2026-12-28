"use strict";
// Metro adapter (RN P3): replaces the vendored BackHandler.ios.js
// no-op (Metro bundles platform 'ios', so the Android hardware-back
// implementation never loads). Real handler stack + exitApp over
// Sevyn.closeApp; see rn-p3.js.
const { sharedBackHandler } = require("./rn-p3.js");
module.exports = sharedBackHandler;
module.exports.default = sharedBackHandler;
Object.defineProperty(module.exports, "__esModule", { value: true });
