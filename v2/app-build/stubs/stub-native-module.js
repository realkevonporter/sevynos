// BatchedBridge NativeModules (final-4, Wave D semantics): real
// special modules resolve through the same registry
// TurboModuleRegistry uses, so NativeModules.X and
// TurboModuleRegistry.get('X') agree. Enumeration is truthful:
// has/ownKeys/descriptor cover exactly the provided specials.
// Unknown modules return undefined (vendored RN semantics) so
// feature detection `if (NativeModules.X)` works — the old S1
// loud proxy claimed every module existed and broke that check;
// the divergence is removed (Wave D). Calling a method on an
// absent module is then the caller's TypeError, exactly as RN.
"use strict";

const SPECIAL_NAMES = [
  "Appearance",
  "DeviceInfo",
  "NativeDeviceInfo",
  "PlatformConstants",
  "Networking",
  "UIManager",
  "Clipboard",
  "Vibration",
  "ToastAndroid",
  "AccessibilityInfo",
  "AccessibilityManager",
  "I18nManager",
  "DeviceEventManager",
  "StatusBarManager",
  "PermissionsAndroid",
  "DevMenu",
  "DevSettings",
  "SettingsManager",
  "PushNotificationManager",
  "AlertManager",
  "ActionSheetManager",
  "ShareModule",
  "LinkingManager",
  "AppState",
  "KeyboardObserver",
  "SourceCode",
  "ExceptionsManager",
  "BlobModule",
  "FileReaderModule",
  "ImageStoreManager",
  "ImageEditingManager",
  "SegmentFetcher",
  "NativePerformanceCxx",
];
function special(name) {
  if (name === "Appearance") return require("./appearance.js").nativeAppearanceModule();
  if (!SPECIAL_NAMES.includes(name)) return null;
  try {
    return require("./stub-turbo-module-registry.js").get(name);
  } catch {
    return null;
  }
}
function nativeModules() {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "then" || prop === "catch" || prop === "finally") return undefined;
        if (typeof prop !== "string") return undefined;
        return special(prop) || undefined;
      },
      has(_target, prop) {
        return typeof prop === "string" && !!special(prop);
      },
      ownKeys() {
        return SPECIAL_NAMES.filter((name) => !!special(name));
      },
      getOwnPropertyDescriptor(_target, prop) {
        if (typeof prop !== "string") return undefined;
        const mod = special(prop);
        if (!mod) return undefined;
        return { enumerable: true, configurable: true, value: mod };
      },
    },
  );
}

module.exports = {
  get: (name) => special(name) || null,
  getEnforcing: (name) => {
    const mod = special(name);
    if (mod) return mod;
    const { unsupportedError } = require("./unsupported.js");
    throw unsupportedError(
      "NativeModules.getEnforcing('" + name + "') — module not provided on SevynOS",
    );
  },
  default: nativeModules(),
};
Object.defineProperty(module.exports, "__esModule", { value: true });
