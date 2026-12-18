"use strict";
// SevynOS S1 fake-success purge — shared honest-failure helpers.
//
// Rule (Kevon, 2026-12-18): a shim must never resolve/report success
// for work that did not happen. Promise APIs whose success implies
// work was done REJECT with ERR_SEVYNOS_UNSUPPORTED; fire-and-forget
// void APIs (toast hide, splash hide, listener registration) stay
// void so startup cannot crash, but log loudly (once per surface)
// and report truthful state from their query APIs. Money/auth
// surfaces hard-throw synchronously: a payment or credential call
// must never look like it went through.
const CODE = "ERR_SEVYNOS_UNSUPPORTED";
const warned = new Set();

function unsupportedError(what) {
  const error = new Error(
    "[SevynOS unsupported] " +
      what +
      " is not available on SevynOS; it did not run. " +
      "No fake success is reported for it.",
  );
  error.code = CODE;
  return error;
}

function rejectUnsupported(what) {
  warnUnsupported(what);
  return Promise.reject(unsupportedError(what));
}

function warnUnsupported(what) {
  if (warned.has(what)) return;
  warned.add(what);
  const log = typeof console !== "undefined" && console.error ? console.error : null;
  if (log) {
    log(
      "[SevynOS unsupported] " + what + " is not available on SevynOS; it did not run.",
    );
  }
}

const MONEY_AUTH =
  /stripe|payment|purchase|billing|checkout|wallet|iap|inapp|coin|payout|auth|credential|password|biometric|keychain|passkey|applepay|googlepay/i;

function isMoneyAuthName(name) {
  return typeof name === "string" && MONEY_AUTH.test(name);
}

// Unknown native-module method call: money/auth hard-throws, anything
// else logs loudly and rejects. Listener registration is the one
// exception (see unknownModule): it is a synchronous void API whose
// rejection would break mount, so it returns a real subscription
// object and warns that the event will never fire.
function unknownMethodCall(moduleName, methodName) {
  const what = moduleName + "." + methodName + "()";
  if (isMoneyAuthName(moduleName) || isMoneyAuthName(methodName)) {
    warnUnsupported(what);
    throw unsupportedError(what + " (money/auth surface)");
  }
  return rejectUnsupported(what);
}

const LISTENER_METHODS = new Set([
  "addListener",
  "addEventListener",
  "removeListener",
  "removeListeners",
  "removeEventListener",
]);

// Proxy for a native module the host does not provide. Property
// access never throws (load-time enumeration, getConstants and
// exportedMethods must keep working or the bundle dies at mount);
// only calling a method fails, loudly and truthfully.
function unknownModule(moduleName) {
  const name = String(moduleName || "UnknownNativeModule");
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "then" || prop === "catch" || prop === "finally") return undefined;
        if (typeof prop !== "string") return undefined;
        if (prop === "exportedMethods" || prop === "modulesConstants") return {};
        if (prop === "getConstants") {
          // Dimensions is read at load by RN core (NativeDeviceInfo);
          // the window size is real host state, everything else about
          // an unknown module's constants is unknown — return only
          // the Dimensions record, never invented constants.
          return () => {
            const sevyn =
              typeof globalThis !== "undefined" ? globalThis.Sevyn : undefined;
            const w = sevyn && typeof sevyn.width === "number" ? sevyn.width : 800;
            const h = sevyn && typeof sevyn.height === "number" ? sevyn.height : 500;
            return {
              Dimensions: {
                window: { width: w, height: h, scale: 1, fontScale: 1 },
                screen: { width: w, height: h, scale: 1, fontScale: 1 },
              },
            };
          };
        }
        const method = function () {
          if (LISTENER_METHODS.has(prop)) {
            warnUnsupported(name + "." + prop + "() (event will never fire)");
            return { remove() {} };
          }
          const result = unknownMethodCall(name, prop);
          // Subscription shape rides along so `x.addListener().remove`
          // style chains on a rejected promise do not crash before
          // the caller sees the rejection.
          result.remove = () => {};
          return result;
        };
        // Callable-with-properties: NativeModules.Foo.bar.baz() chains
        // resolve through the same honest failure, naming the leaf.
        return new Proxy(method, {
          get(_t, sub) {
            if (sub === "then" || sub === "catch" || sub === "finally") return undefined;
            if (typeof sub !== "string") return undefined;
            if (sub === "exportedMethods" || sub === "modulesConstants") return {};
            if (sub === "getConstants") return unknownModule(name).getConstants;
            return function () {
              if (LISTENER_METHODS.has(sub)) {
                warnUnsupported(
                  name + "." + prop + "." + sub + "() (event will never fire)",
                );
                return { remove() {} };
              }
              const result = unknownMethodCall(name + "." + prop, sub);
              result.remove = () => {};
              return result;
            };
          },
        });
      },
    },
  );
}

module.exports = {
  CODE,
  unsupportedError,
  rejectUnsupported,
  warnUnsupported,
  isMoneyAuthName,
  unknownMethodCall,
  unknownModule,
};
