// SevynOS — generic package stub, honest failure (S1, 2026-12-18).
// Packages routed here by metro GENERIC_PKGS (Stripe, view-shot,
// qrcode-svg, wallet-manager, firebase/app, ...) have no SevynOS
// implementation. The old stub resolved every call with undefined —
// Stripe payment calls included. Now:
//  * money/auth-named calls (initStripe, confirmPayment, ...) THROW
//    synchronously;
//  * other plain-function API calls log loudly and REJECT with
//    ERR_SEVYNOS_UNSUPPORTED;
//  * components still render their children (providers/wrappers must
//    not blank the tree at mount) and warn once that they are inert.
// Property access never throws, so load-time imports/enumeration keep
// working; only calling the missing API fails.
const React = require("react");
const {
  isMoneyAuthName,
  rejectUnsupported,
  unsupportedError,
  warnUnsupported,
} = require("./unsupported.js");

function isComponentCall(name, args) {
  const first = args && args[0];
  if (first && typeof first === "object" && "children" in first) return true;
  // Uppercase export called with a props object is a component render
  // (QRCode, MultiSlider, ImageViewing...); a lowercase export is an
  // API function. The default export is treated as a component only
  // when it receives props.
  if (name && /^[A-Z]/.test(name)) return true;
  if (!name && first && typeof first === "object") return true;
  return false;
}

function makeStub(name) {
  const label = name || "generic-package default export";
  function StubComponent(props) {
    warnUnsupported(label + " component (inert; renders children only)");
    if (props && props.children != null)
      return React.createElement(React.Fragment, null, props.children);
    return null;
  }
  return new Proxy(StubComponent, {
    get(_t, prop) {
      if (prop === "__esModule") return true;
      if (prop === "prototype" || prop === "isReactComponent") return undefined;
      if (prop === "then" || prop === "catch" || prop === "finally") return undefined;
      if (typeof prop !== "string") return undefined;
      return makeStub(prop);
    },
    apply(_t, _thisArg, args) {
      const first = args && args[0];
      const moneyArg =
        first &&
        typeof first === "object" &&
        ("publishableKey" in first || "paymentMethodId" in first);
      // Components (StripeProvider with children) render inert;
      // money/auth API calls (initStripe, confirmPayment) throw.
      if (isComponentCall(name, args) && !moneyArg) return StubComponent(first || {});
      if (isMoneyAuthName(name) || moneyArg) {
        warnUnsupported(label + "() (money/auth surface)");
        throw unsupportedError(label + "() (money/auth surface)");
      }
      const result = rejectUnsupported(label + "()");
      result.remove = () => {};
      return result;
    },
  });
}

const stub = makeStub(null);
module.exports = new Proxy(
  { default: stub },
  {
    get(_t, prop) {
      if (prop === "__esModule") return true;
      if (prop === "default") return stub;
      if (typeof prop !== "string") return undefined;
      return makeStub(prop);
    },
  },
);
