// SevynOS v2 — Store entry point (evaluated by Hermes in the
// host). Renders <Store /> into the app window. Also registers
// with AppRegistry when the Fabric host provides it, so the
// bundle carries the standard RN entry contract.

import * as React from "react";
import { render } from "../../rn/renderer/sevyn-renderer";
import { ErrorBoundary } from "./error-boundary";
import { Store } from "./Store";

function StoreRoot(): React.ReactElement {
  return React.createElement(ErrorBoundary, null, React.createElement(Store));
}

const registry = (
  globalThis as unknown as {
    AppRegistry?: {
      registerComponent: (name: string, factory: () => unknown) => void;
    };
  }
).AppRegistry;
if (registry && typeof registry.registerComponent === "function") {
  registry.registerComponent("store", () => StoreRoot);
}

render(React.createElement(StoreRoot), {
  width: Sevyn.width || 800,
  height: Sevyn.height || 500,
  backgroundColor: "#111827",
});
