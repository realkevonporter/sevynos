// Ambient declarations for the bare module "sevyn-web-view" —
// the typed JS wrapper over the host's native SevynWebView
// Fabric component (v2/rn/renderer/sevyn-web-view.tsx, resolved
// by metro.config.js + build-user-app.mjs). The v2/apps tsconfig
// cannot see that file (include is ["src"]), so the used surface
// is declared here with the wrapper's real signatures. Keep in
// lockstep with sevyn-web-view.tsx.

declare module "sevyn-web-view" {
  import type * as React from "react";

  export interface SevynWebViewProps {
    /** sevyn-webd tab id whose page texture to present. */
    tabId: string;
    /** Page zoom factor (1 = 100%). */
    zoom?: number;
    style?: object;
    /** App chrome painted over the page. */
    children?: React.ReactNode;
  }

  export function SevynWebView(props: SevynWebViewProps): React.ReactElement;

  export default SevynWebView;
}
