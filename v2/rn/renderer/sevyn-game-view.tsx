// Sevyn game engine slice 2 — the JS GameView: a hand-written
// TypeScript wrapper over the host's native SevynGameView Fabric
// component, imported by apps as the bare module
// "sevyn-game-view" (metro.config.js + build-user-app.mjs resolve
// it to this file, the sevyn-map-view shape). SevynOS has no
// codegen step for its own components, so the registration below
// is the spec: uiViewClassName + validAttributes must match
// sevyn-game-view.h/.cc exactly.
//
// The surface itself paints nothing until sevyn-gamed publishes
// a wgpu frame into /sevyn-game-<surfaceId>: the app feeds
// frames with Sevyn.gameRender(surfaceId, drawListJson) under
// the "game" manifest permission and checks
// Sevyn.gameSurfaceStatus() for the honest adapter label
// (backend/device/software). Children render as HUD chrome over
// the game.
//
// validAttributes values are `true`, never `{}` (the S3 finding:
// with `{}` Fabric never delivers the props).
import * as React from "react";
// Deep import: the public react-native entry does not export the
// native-component registry (codegen normally generates this).
// @ts-ignore - no types for the deep path
import * as NativeComponentRegistry from "react-native/Libraries/NativeComponent/NativeComponentRegistry";

export interface GameViewProps {
  /** Game surface id 1..4 (/sevyn-game-<id>); default 1. */
  surfaceId?: number;
  style?: object;
  /** HUD chrome painted over the game frame. */
  children?: React.ReactNode;
}

const NativeGameView: any = NativeComponentRegistry.get("SevynGameView", () => ({
  uiViewClassName: "SevynGameView",
  validAttributes: {
    surfaceId: true,
  },
  directEventTypes: {},
}));

export function SevynGameView(props: GameViewProps): React.ReactElement {
  return (
    <NativeGameView surfaceId={props.surfaceId ?? 1} style={props.style}>
      {props.children}
    </NativeGameView>
  );
}

export default SevynGameView;
