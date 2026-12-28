"use strict";
// Metro adapter (RN P3): replaces ToastAndroid.ios.js /
// ToastAndroidFallback (warn-only). Real toast over the SevynOS
// notification pipeline; see rn-p3.js.
const { sharedToast } = require("./rn-p3.js");
module.exports = sharedToast;
module.exports.default = sharedToast;
Object.defineProperty(module.exports, "__esModule", { value: true });
