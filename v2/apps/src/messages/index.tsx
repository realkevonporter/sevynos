// SevynOS Messages — Fabric entry (Phase 1 of the Messages rebuild).
//
// The Messages half of v2/apps/src/Comms.tsx, ported to the real
// React Native runtime under Fabric (SCOPE §3/D3). There is no
// `render` import for Fabric: the entry only registers the component
// and the native side owns the mount (AppRegistry + startSurface —
// see PROBE0.md). Identity is fixed: this bundle IS Messages
// (appId "messages"); Calls keeps the reconciler comms.hbc.
//
// Built with:
//   v2/app-build/build-user-app.mjs --bundler metro --renderer fabric
// (manifest "renderer": "fabric" selects Fabric at launch).

import * as React from "react";
import { AppRegistry } from "react-native";
import { Messages } from "./Messages";

AppRegistry.registerComponent("messages", () => Messages);
