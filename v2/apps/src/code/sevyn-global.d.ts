// Ambient declaration for the Sevyn host global — the subset this
// app (and the copied theme/cli support files) touches. In the
// sevynos repo tree the full declaration lives in v2/apps/src/jsx.d.ts;
// this copy keeps the Sevyn Code source dir self-contained for
// build-user-app.mjs --src and for a standalone `tsc --noEmit`.
// Signatures match jsx.d.ts — do not invent new host functions here.

declare global {
  const Sevyn: {
    // One-shot run of /usr/local/bin/sevyn only; returns
    // "<exit-code>\n<output>". Gated by the cli.exec permission.
    exec(cmdline: string): string;
    // Same run off the JS thread; a Promise of the same shape.
    execAsync(cmdline: string): Promise<string>;
    // Status push subscription (settings.changed etc.).
    onStatus(fn: (ev: unknown) => void): void;
    // wgpu game surface (engine slice 4 model viewer / play in
    // editor): gated by the "game" permission. Signatures match
    // v2/apps/src/jsx.d.ts.
    gameSurfaceStatus(): {
      ok: boolean;
      backend?: string;
      device?: string;
      deviceType?: string;
      software?: boolean;
      frames?: number;
      error?: string;
      code?: string;
      code?: string;
    };
    gameRender(
      surfaceId: number,
      drawListJson: string,
    ): {
      ok: boolean;
      frame?: number;
      backend?: string;
      device?: string;
      deviceType?: string;
      software?: boolean;
      error?: string;
      models?: unknown[];
    };
    // Multiplayer + direct swapchain (engine completion):
    // gameNet forwards NET verbs to sevyn-gamed (host/join/
    // start/snapshot/poll/leave; LAN/direct only, labeled in
    // replies). gamePresent start/move/stop/status adopts the
    // daemon swapchain surface into the game-view rect via
    // Genesis (kind=game); failure keeps SHM, labeled.
    gameNet(json: string): {
      ok: boolean;
      error?: string;
      [key: string]: unknown;
    };
    gamePresent(json: string): {
      ok: boolean;
      present?: string;
      pid?: number;
      error?: string;
      [key: string]: unknown;
    };
    log(msg: string): void;
  };
}

export {};
