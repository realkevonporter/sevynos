// SevynOS host components (the ones the renderer implements; see
// v2/shell/src/host.ts — the constants are the strings themselves, not
// components, because esbuild's classic JSX transform turns <View>
// into React.createElement(View)). BlurView is the real backdrop
// blur (intensity/tint props, children stay sharp) — shell
// components and apps get the same glass the stock shell uses.

export const View = "View" as const;
export const Text = "Text" as const;
export const Image = "Image" as const;
export const Pressable = "Pressable" as const;
export const ScrollView = "ScrollView" as const;
export const TextInput = "TextInput" as const;
export const WebView = "WebView" as const;
export const BlurView = "BlurView" as const;
