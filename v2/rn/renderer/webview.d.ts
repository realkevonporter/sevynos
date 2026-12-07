// Type declarations for the WebView component (plain JS,
// ./webview.js). Apps import the component from here; the host
// functions it calls (Sevyn.exec, Sevyn.hasPermission) are declared
// on the Sevyn global (see v2/shell/src/jsx.d.ts and
// v2/apps/src/jsx.d.ts).

import type * as React from "react";

export interface WebViewSource {
  uri: string;
}

export interface WebViewNavigationState {
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  // The CDP tab id of the settled tab (null before the first
  // settle) — the Browser app's tab strip needs it. The design's
  // {url, title, canGoBack, canGoForward, loading} shape is the
  // minimum; this is an extension, as is `error`.
  tabId: string | null;
  // The `browser open` failure, when the open itself failed (null
  // otherwise). The component shows it as its failure text.
  error: string | null;
}

export interface WebViewEmbedState {
  // "yes <x>,<y>,<w>x<h>" once the host confirms the embed, "no"
  // when nothing is adopted, null before the first embed attempt.
  embedded: string | null;
  // The embed failure to show (null when the embed succeeded, or
  // when nothing was attempted yet).
  error: string | null;
  // True once a CONFIRMED embed died (Chromium closed under us):
  // the WebView renders its structured crash-recovery fallback
  // (icon + diagnostic + retry) instead of the plain failure text,
  // and the app can tell "died" from "never embedded". False
  // otherwise — a "no" before any confirmed embed is not a crash.
  crashed: boolean;
}

export interface WebViewProps {
  source?: WebViewSource | null;
  // The tab this component shows (the Browser's active tab id, or
  // null when the app drives the WebView without tabs). A change to
  // a different tab is an ADOPT (the tab already exists); the same
  // tab with a new source URI is a NAVIGATION.
  tabId?: string | null;
  onNavigationStateChange?: (state: WebViewNavigationState) => void;
  onEmbedStateChange?: (state: WebViewEmbedState) => void;
  style?: any;
}

export interface WebViewHandle {
  goBack(): Promise<boolean>;
  goForward(): Promise<boolean>;
  reload(): Promise<boolean>;
  // Run the embed-death poll synchronously (the interval is only
  // the backstop): the Browser calls this from refresh() after
  // `browser status` reports the died transition, so the crash
  // fallback renders deterministically.
  checkEmbedded(): void;
  // Retry after a crash: re-open the dead tab's URL.
  retry(): Promise<boolean>;
}

// The component is a forwardRef wrapper: pass a ref to reach
// goBack / goForward / reload. (useImperativeHandle is React-level;
// the custom reconciler resolves the ref to the handle.)
export const WebView: React.ForwardRefExoticComponent<
  WebViewProps & React.RefAttributes<WebViewHandle>
>;
