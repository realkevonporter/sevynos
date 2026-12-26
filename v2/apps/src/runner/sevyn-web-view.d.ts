declare module "sevyn-web-view" {
  import type * as React from "react";
  export interface SevynWebViewProps {
    tabId: string;
    zoom?: number;
    style?: object;
    children?: React.ReactNode;
  }
  export function SevynWebView(props: SevynWebViewProps): React.ReactElement;
  export default SevynWebView;
}
