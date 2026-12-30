"use strict";
// Loud stub for Expo modules SevynOS does not implement yet
// (Wave C). Importing resolves (feature detection can run), but
// any property access returns a function/component that throws
// ERR_SEVYNOS_UNSUPPORTED naming the module — never fake success,
// never a resolver error. Per-module files bind the name.
function makeLoudExpoStub(moduleName) {
  const fail = (what) => {
    const e = new Error(
      "ERR_SEVYNOS_UNSUPPORTED: " + moduleName + (what ? "." + what : "") +
        " is not implemented on SevynOS yet",
    );
    e.code = "ERR_SEVYNOS_UNSUPPORTED";
    throw e;
  };
  const fn = function () { fail(""); };
  const proxy = new Proxy(fn, {
    get(_t, prop) {
      if (prop === "__esModule") return true;
      if (prop === "default") return proxy;
      if (prop === Symbol.toPrimitive || prop === Symbol.iterator) return undefined;
      if (prop === "then") return undefined;
      return function () { fail(String(prop)); };
    },
    apply() { fail(""); },
    construct() { fail(""); },
  });
  return proxy;
}
module.exports = makeLoudExpoStub;
