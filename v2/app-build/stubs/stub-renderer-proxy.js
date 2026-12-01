// Stand-in for real react-native's RendererProxy / RendererImplementation
// / ReactFabric shim. On the SevynOS host there is no Fabric renderer:
// the v2 renderer (react-reconciler) is the only renderer, so any
// real-RN module that reaches for the Fabric host config gets a
// no-op stand-in instead of a module whose top level dereferences
// the `nativeFabricUIManager` global (which does not exist here).
// Finder methods answer null (matching the shim's findNodeHandle);
// command methods are no-ops.
//
// EXCEPTION — renderElement must actually render: real
// renderApplication ends with Renderer.renderElement({element,
// rootTag}), and a no-op there means the Metro bundle loads, runs,
// and mounts nothing (m9: "no ops"). It delegates to the v2
// reconciler's render. rootTag is the host's single root surface
// (tag 1, matching the shim's AppRegistry); the reconciler keeps
// one root, so the tag is accepted and not otherwise used. The
// require is lazy (call time, not load time) so the stub stays
// load-safe for every module that reaches for the Fabric config.
"use strict";

function renderElement({ element }) {
  const renderer = require("sevyn-renderer");
  const host = typeof Sevyn !== "undefined" ? Sevyn : null;
  const width = host && typeof host.width === "number" ? host.width : 800;
  const height = host && typeof host.height === "number" ? host.height : 500;
  renderer.render(element, {
    width,
    height,
    backgroundColor: "#f9fafb",
  });
}

function makeRendererProxy() {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "__esModule") return undefined;
        if (prop === "then") return undefined;
        if (prop === "renderElement") return renderElement;
        if (
          prop === "findNodeHandle" ||
          prop === "getNodeFromInternalInstanceHandle" ||
          prop === "getPublicInstanceFromInternalInstanceHandle" ||
          prop === "getNodeFromPublicInstance" ||
          prop === "findHostInstance_DEPRECATED"
        ) {
          return () => null;
        }
        return () => undefined;
      },
    },
  );
}

const proxy = makeRendererProxy();
// Own property, not just a Proxy-trap answer: `import * as Renderer`
// (Babel _interopRequireWildcard) copies only the target's own
// enumerable keys into the namespace object, so a trap-only
// renderElement would be invisible to renderApplication.
proxy.renderElement = renderElement;
module.exports = proxy;
module.exports.default = proxy;
