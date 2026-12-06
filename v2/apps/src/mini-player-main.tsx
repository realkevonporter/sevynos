// SevynOS v2 — Music mini player entry point (evaluated by Hermes
// in the host). Renders <MiniPlayer /> into the mini-player window
// (P6: sized from Sevyn.width/height — the host's configure after
// the mini player's compact-size request, 420x172 of content —
// falling back to the compact size before the resize lands).

import * as React from "react";
import { render } from "../../rn/renderer/sevyn-renderer";
import { ErrorBoundary } from "./error-boundary";
import { MiniPlayer, MINI_PLAYER_WIDTH, MINI_PLAYER_HEIGHT } from "./MiniPlayer";

// A render error with no boundary unmounts the root and the window
// goes blank (2026-12-04: pressing play threw in the post-play
// commit). The boundary keeps a fallback screen with a retry
// instead of the blank window — the same guard as the Music entry.
render(React.createElement(ErrorBoundary, null, React.createElement(MiniPlayer)), {
  width: Sevyn.width || MINI_PLAYER_WIDTH,
  height: Sevyn.height || MINI_PLAYER_HEIGHT,
  backgroundColor: "#f9fafb",
});
