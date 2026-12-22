// SevynOS v2 shell — ambient types for @expo/vector-icons.
//
// The shell bundle aliases @expo/vector-icons (and its
// react-native / expo-font peers) in build-shell.mjs, and the
// Ionicons / MaterialCommunityIcons fonts are staged into the
// shell assets — but the shell package has no node_modules of
// its own, so tsc cannot see the real package types. These
// declarations cover exactly the subpath imports the shell
// uses (see vector-icon.tsx): a default-export component taking
// name / size / color / style.

declare module "@expo/vector-icons/Ionicons" {
  import type { ComponentType } from "react";
  const Ionicons: ComponentType<{
    name: string;
    size?: number;
    color?: string;
    style?: unknown;
    testID?: string;
  }>;
  export default Ionicons;
}

declare module "@expo/vector-icons/MaterialCommunityIcons" {
  import type { ComponentType } from "react";
  const MaterialCommunityIcons: ComponentType<{
    name: string;
    size?: number;
    color?: string;
    style?: unknown;
    testID?: string;
  }>;
  export default MaterialCommunityIcons;
}
