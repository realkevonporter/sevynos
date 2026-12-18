// Stand-in for real react-native's BatchedBridge NativeModules (and
// BatchedBridge / MessageQueue). Appearance is the real shared
// module. Every other native module is unknown on SevynOS: property
// access is safe (load-time enumeration, getConstants Dimensions,
// exportedMethods), but calling a method logs loudly and rejects
// with ERR_SEVYNOS_UNSUPPORTED — money/auth names hard-throw (S1
// fake-success purge, 2026-12-18; the old Proxy resolved undefined
// for everything). The real NativeModules file exports a `default`
// object, so this stub does too.
"use strict";
const { unknownModule } = require("./unsupported.js");

function nativeModules() {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "Appearance")
          return require("./appearance.js").nativeAppearanceModule();
        if (prop === "then" || prop === "catch" || prop === "finally") return undefined;
        if (typeof prop !== "string") return undefined;
        return unknownModule(prop);
      },
    },
  );
}

module.exports = {
  get: (name) =>
    name === "Appearance"
      ? require("./appearance.js").nativeAppearanceModule()
      : unknownModule(name),
  getEnforcing: (name) =>
    name === "Appearance"
      ? require("./appearance.js").nativeAppearanceModule()
      : unknownModule(name),
  // BatchedBridge NativeModules shape.
  default: nativeModules(),
};

// Mark as an ES module (the real package is ESM with a default
// export): without this, Babel wraps the stub as { default: exports }
// and `X.default` resolves to the exports object, not the default.
Object.defineProperty(module.exports, "__esModule", { value: true });
