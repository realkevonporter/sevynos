declare module "sevyn-game-view" {
  import type * as React from "react";
  export interface SevynGameViewProps {
    surfaceId?: number;
    style?: object;
    children?: React.ReactNode;
  }
  export function SevynGameView(props: SevynGameViewProps): React.ReactElement;
  export default SevynGameView;
}
