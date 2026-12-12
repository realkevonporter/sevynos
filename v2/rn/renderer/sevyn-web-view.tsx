// Sevyn Browser — the JS SevynWebView: a hand-written TypeScript
// wrapper over the host's native SevynWebView Fabric component,
// imported by apps as the bare module "sevyn-web-view"
// (metro.config.js + build-user-app.mjs resolve it to this file,
// the sevyn-map-view shape). SevynOS has no codegen step for its
// own components, so the registration below is the spec:
// uiViewClassName and validAttributes must match the host
// component exactly.
//
// validAttributes values are `true`, never `{}`: with `{}` the
// component mounts but Fabric never delivers the props (the
// SevynMapView S3 finding).
//
// The page itself lives in sevyn-webd (WPE WebKit); this view is
// only the surface. `tabId` selects which daemon tab's texture
// to present, `zoom` is the page zoom factor. Navigation and
// tab state go through the `sevyn web …` CLI (webd.ts), not
// through this component — no events or commands in v1.
// Children render as app chrome over the page.
import * as React from "react";
// Deep import: the public react-native entry does not export the
// native-component registry (codegen normally generates this
// wiring).
// @ts-ignore - no types for the deep path
import * as NativeComponentRegistry from "react-native/Libraries/NativeComponent/NativeComponentRegistry";

export interface SevynWebViewProps {
  /** sevyn-webd tab id whose page texture to present. */
  tabId: string;
  /** Page zoom factor (1 = 100%). */
  zoom?: number;
  style?: object;
  /** App chrome painted over the page. */
  children?: React.ReactNode;
}

const NativeWebView: any = NativeComponentRegistry.get("SevynWebView", () => ({
  uiViewClassName: "SevynWebView",
  validAttributes: {
    tabId: true,
    zoom: true,
  },
  directEventTypes: {},
}));

export function SevynWebView(props: SevynWebViewProps): React.ReactElement {
  return (
    <NativeWebView style={props.style} tabId={props.tabId} zoom={props.zoom ?? 1}>
      {props.children}
    </NativeWebView>
  );
}

export default SevynWebView;
