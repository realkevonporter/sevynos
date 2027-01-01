// SevynOS host components (react-reconciler host config).
// The renderer implements exactly these seven; anything else is a bug.
// Styles are the subset the host's applyStyle understands (see
// v2/rn/README.md): Yoga layout props + backgroundColor, color,
// fontSize, fontWeight, textAlign, borderRadius.
//
// React 19 types put the JSX namespace under React.JSX; this augments
// it with the Sevyn host elements.

import "react";

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      View: any;
      Text: any;
      Image: any;
      Pressable: any;
      ScrollView: any;
      TextInput: any;
      WebView: any;
    }
  }
}

declare global {
  interface SevynAppInfo {
    id: string;
    name: string;
    version: string;
    // Manifest build counter (0/absent on old bundles/registries).
    build?: number;
    color: string;
    glyph: string;
    system: boolean;
    protected: boolean;
    // Per-app single-instance flag (false = multi-instance:
    // Files, Terminal, Notes, Browser). Absent on old list lines.
    singleInstance: boolean;
    permissions: string[];
  }

  // Menus (M4, Genesis menu program, design §2 + §6). The wire
  // model: one top-level menu per `menu-set` op. The JS side keeps
  // the SevynMenuItem shape below (plus `shortcut` / `checked` /
  // `submenu`); the host translates it to the bridge JSON and the
  // pick dispatches by `id` — the JS that owns the menu maps the
  // id to its action. No `onSelect` here: Genesis reports the pick,
  // it never calls a JS closure.
  interface SevynMenuItem {
    id: string;
    label: string;
    icon?: string;
    // Display only — Genesis never dispatches shortcuts.
    shortcut?: string;
    checked?: boolean;
    disabled?: boolean;
    separator?: boolean;
    submenu?: SevynMenuItem[];
  }

  interface SevynMenu {
    id: string;
    title: string;
    items: SevynMenuItem[];
    // Width override in pixels; default 220, clamped to 200–320.
    width?: number;
  }

  // One controller, as Sevyn.gamepads()/getGamepadState report it
  // (the host reshapes sevyn-gamepadd pads into this shape).
  // Buttons use the standard mapping order (0 A, 1 B, 2 X, 3 Y,
  // 4 LB, 5 RB, 6 LT, 7 RT, 8 Back, 9 Start, 10 L3, 11 R3,
  // 12-15 D-pad, 16 Guide); axes are [LX, LY, RX, RY] in -1..1.
  // See v2/apps/src/gamepad.ts for the typed wrapper + constants.
  interface SevynGamepad {
    index: number;
    /** Display name, e.g. "Xbox Wireless Controller". */
    id: string;
    name: string;
    connected: boolean;
    /** Battery percent 0..100, or null when the pad reports none. */
    battery: number | null;
    batteryCharging?: boolean;
    /** Pressed/not per button, standard mapping order. */
    buttons: boolean[];
    /** Analog value 0..1 per button (triggers). */
    buttonValues: number[];
    axes: number[];
    mapping: string;
    rumble: boolean;
    vendor: number;
    product: number;
    /** Daemon monotonic timestamp of the state (ms). */
    timestamp: number;
  }

  // One sevyn-gamepadd WATCH event, as Sevyn.subscribeGamepad
  // delivers it (the "sevynGamepad" DeviceEvent carries the same
  // object; "gamepadconnected"/"gamepaddisconnected"/
  // "gamepadbutton" carry the connected/disconnected/button-edge
  // subsets). "watch" is the initial snapshot on subscribe.
  interface SevynGamepadEvent {
    type: "watch" | "connected" | "disconnected" | "state";
    index?: number;
    id?: string;
    pad?: SevynGamepad;
    pads?: SevynGamepad[];
    /** state events: analog button values 0..1. */
    buttons?: number[];
    /** state events: pressed/not per button. */
    buttonPressed?: boolean[];
    axes?: number[];
    timestamp?: number;
    // The daemon's untouched JSON line (fields this type does not
    // know yet are never lost).
    raw: string;
  }

  interface SevynGamepadButtonEvent {
    index?: number;
    button: number;
    pressed: boolean;
    value: number;
  }

  const Sevyn: {
    yogaCreateNode(): number;
    yogaFreeNode(id: number): void;
    yogaSetStyle(id: number, style: any): void;
    yogaSetMeasureFunc(
      id: number,
      fn: (
        w: number,
        wm: number,
        h: number,
        hm: number,
      ) => { width: number; height: number },
    ): void;
    yogaClearMeasureFunc(id: number): void;
    yogaSetChildren(id: number, kids: number[]): void;
    yogaCalculateLayout(id: number, width: number, height: number): void;
    yogaGetLayout(id: number): { x: number; y: number; width: number; height: number };
    measureText(
      text: string,
      size: number,
      bold: boolean,
      maxWidth: number,
    ): { width: number; height: number };
    present(ops: any[], backgroundColor: string): void;
    onPointer(fn: (ev: any) => void): void;
    // Drag-and-drop (gap unit 15, audit #18): the renderer
    // subscribes in render(); startFileDrag starts a Wayland DnD
    // drag carrying the given absolute paths, false when there is
    // no compositor drag to start (headless runs). The optional
    // label is the drag's display name, painted on the drag-icon
    // surface (PR 7).
    onDragDrop(fn: (ev: any) => boolean | void): void;
    startFileDrag(paths: string[], label?: string): boolean;
    onKey(fn: (ev: any) => void): void;
    onStatus(fn: (ev: any) => void): void;
    getStatus(): { [key: string]: string };
    // App identity (set by the host; the shell reads "shell" here).
    // Window size in pixels (set by the host from the real surface;
    // updated on resize — M9).
    width: number;
    height: number;
    appId: string;
    appName: string;
    appColor: string;
    appGlyph: string;
    hasPermission(name: string): boolean;
    // One-shot run of /usr/local/bin/sevyn only; returns
    // "<exit-code>\n<output>". Gated by the cli.exec permission.
    exec(cmdline: string): string;
    // Same run off the JS thread (M9 wifi scan/connect): a Promise
    // of the same "<exit-code>\n<output>" shape.
    execAsync(cmdline: string): Promise<string>;
    // execAsync with live output chunks (wifi connect ladder
    // notes); resolves the same "<exit-code>\n<output>" shape.
    execStream(cmdline: string, onChunk: (chunk: string) => void): Promise<string>;
    // RN audio module (port of PR #129): async audiod calls. Each
    // returns a Promise of ONE JSON line — the daemon's reply, or a
    // synthesized {ok:false, code, error} line. The JS adapter
    // (v2/rn/renderer/sevyn-audio.js) parses the line and rejects
    // with an AudiodError carrying the stable code. Never rejects;
    // a dead daemon is an {ok:false} line, never a hang.
    audioPlay(path: string): Promise<string>;
    audioPause(): Promise<string>;
    audioResume(): Promise<string>;
    audioStop(): Promise<string>;
    audioSeek(seconds: number): Promise<string>;
    audioVolume(volume: number): Promise<string>;
    // Hardware Master level (MIXERVOLUME): the one system volume —
    // scales Music and Chromium alike.
    audioMixerVolume(volume: number): Promise<string>;
    audioStatus(): Promise<string>;
    audioScan(directory?: string): Promise<string>;
    // RN video module (M5 media program): async videod calls. Each
    // returns a Promise of ONE JSON line — the daemon's reply, or a
    // synthesized {ok:false, code, error} line. The JS adapter
    // (v2/rn/renderer/sevyn-video.js) parses the line and rejects
    // with a VideodError carrying the stable code. Never rejects;
    // a dead daemon is an {ok:false} line, never a hang. The
    // picture paints through <Image source="video:live:<id>">.
    videoOpen(uri: string): Promise<string>;
    videoPlay(id: number): Promise<string>;
    videoPause(id: number): Promise<string>;
    videoSeek(id: number, seconds: number): Promise<string>;
    videoStop(id: number): Promise<string>;
    videoStatus(id: number): Promise<string>;
    videoSetMuted(id: number, muted: boolean): Promise<string>;
    // Gamepads (controller support): sevyn-gamepadd state +
    // events. Gated by the "gamepad" manifest permission (the
    // shell is exempt). gamepads() is a synchronous snapshot
    // (local-socket roundtrip; throws when the permission is
    // missing or the daemon is unreachable — [] means daemon up,
    // no pads). getGamepadState(i) is one pad or null.
    // subscribeGamepad delivers every WATCH event;
    // onGamepadButton only derived button edges. Both throw when
    // the daemon cannot be reached and return an unsubscribe
    // function. Prefer the wrapper in gamepad.ts.
    gamepads(): SevynGamepad[];
    getGamepadState(index: number): SevynGamepad | null;
    subscribeGamepad(fn: (ev: SevynGamepadEvent) => void): () => void;
    onGamepadButton(fn: (ev: SevynGamepadButtonEvent) => void): () => void;
    // Force-feedback rumble (FF_RUMBLE via sevyn-gamepadd):
    // strong/weak 0..1, ms 0..5000. Returns {ok:true} or
    // {ok:false, error} (a pad without rumble is an honest
    // error); throws only on missing "gamepad" permission.
    gamepadRumble(
      index: number,
      strong: number,
      weak: number,
      ms: number,
    ): { ok: boolean; error?: string };
    // wgpu game surface (engine slice 2, sevyn-gamed): gated by
    // the "game" permission. gameSurfaceStatus reports the real
    // adapter {ok, backend, device, deviceType, software};
    // gameRender forwards one painter-ordered draw-list
    // ({"w":W,"h":H,"quads":[[x,y,w,h,"#rrggbb",radius,z,material,phase],...]})
    // plus optional slice-4 "camera3d" + "meshes" glTF instances
    // (daemon loads allowlisted model paths, textured/depth)
    // to be rendered into /sevyn-game-<surfaceId> for the
    // SevynGameView surface. {ok:false,error} = no adapter/daemon
    // (fall back to RN Views, labeled); software:true = CPU
    // adapter, never dressed as GPU.
    gameSurfaceStatus(): {
      ok: boolean;
      backend?: string;
      device?: string;
      deviceType?: string;
      software?: boolean;
      frames?: number;
      // Host-measured frame stats + adaptive knobs (game-client.h).
      hostFrameMsEma?: number;
      hostFrames?: number;
      hostRenderErrors?: number;
      hostCeilingTier?: number;
      hostAdaptive?: boolean;
      hostTargetFrameMs?: number;
      frameMsEma?: number;
      effectiveQuality?: Record<string, unknown>;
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
      // Slice 4: per-model stats when the frame carried glTF
      // mesh instances (engine ts/engine.ts ModelStats).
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
    // Surface resize (M9): the renderer subscribes in render().
    onWindowResize(fn: (ev: { width: number; height: number }) => void): void;
    listApps(): SevynAppInfo[];
    // Launch an app; with a file path, the app opens that file
    // (a fresh host starts with --open <path>; a running
    // single-instance app gets it as EVENT OPEN).
    launchApp(appId: string, filePath?: string): boolean;
    // The file this app was launched to open (--open <path> from
    // appd); "" when launched without a file.
    openFile: string;
    // Focus a running app (dock click on a running single-instance
    // app): appd raises its window. False when it is not running.
    focusApp(appId: string): boolean;
    // Status publish (P9a): SET one statusd key (fire-and-forget).
    // Messages clears the `messages.openRoom` key after consuming
    // it (the notification overlay sets it when the user taps a
    // banner / Center entry / the Messages dock tile with unread
    // mail). False when statusd cannot be reached.
    setStatus(key: string, value: string): boolean;
    onAppEvent(fn: (line: string) => void): void;
    // Menus (M4, design §6.1–§6.2): register the menu bar (one
    // `menu-set` per menu, after a `menu-clear` — a re-registration
    // replaces the whole bar), open a popup by registered id or
    // with inline items (an ad-hoc context menu — the items are
    // not registered), and dismiss the open menu without a pick.
    // Each returns false when the menu is invalid or the compositor
    // cannot be reached. onMenuPick receives {menu, item} when the
    // user picks an item; onMenuDismiss receives {menu} when the
    // menu closes without a pick (click-away, Esc, Tab). M5
    // builds the UI on these: the shell's menu bar + system menu
    // (the shell registers "system"; apps register their own bars
    // when they grow one).
    setMenuBar(menus: SevynMenu[]): boolean;
    openMenu(opts: {
      menu?: string;
      items?: SevynMenuItem[];
      x: number;
      y: number;
    }): boolean;
    closeMenu(): boolean;
    onMenuPick(fn: (ev: { menu: string; item: string }) => void): void;
    onMenuDismiss(fn: (ev: { menu: string }) => void): void;
    // Focus feed (M5, design §5.5): Genesis broadcasts
    // `focus-changed` to every bridge connection; the host calls
    // the handler with the focused window's app id + title (both
    // empty when no window is focused — the desktop). Only the
    // shell subscribes: its top bar shows the active app's name.
    onFocusChanged(fn: (ev: { appId: string; title: string }) => void): void;
    // Minimized feed (gap unit 36): Genesis broadcasts
    // `minimized-changed` to every bridge connection on every
    // minimize / restore / close-while-minimized; the host calls
    // the handler with the window's session + app id + title and
    // the new minimized state (false covers restore and close).
    // Only the shell subscribes: its dock shows a tile per
    // minimized window right of a separator.
    onMinimizedChanged(
      fn: (ev: {
        session: string;
        appId: string;
        title: string;
        minimized: boolean;
      }) => void,
    ): void;
    // Displays (P5): the bridge display ops, for the Settings
    // Displays section. getDisplayStatus returns the compositor's
    // `display-status` reply JSON as a string (mode + outputs +
    // modes); "" when the compositor cannot be reached.
    // setDisplayMode(mode, side) arms mirror/extend; setDisplayOutput
    // (output, w, h) sets a secondary output's mode. Both return
    // false when the shape is bad or the bridge op fails.
    getDisplayStatus(): string;
    setDisplayMode(mode: string, side: string): boolean;
    setDisplayOutput(output: string, w: number, h: number): boolean;
    // Windows (P6, mini player): setWindowAlwaysOnTop(true) sets
    // the C8 always-on-top flag on this window (stays above normal
    // windows, below Top layer surfaces, without stealing focus);
    // setWindowSize(w, h) sets this window's content size through
    // the C5 window-resize op. Both act on this host's own window
    // only, and return false when the shape is bad or the bridge
    // op fails (no compositor is a false, never a throw).
    setWindowAlwaysOnTop(alwaysOnTop: boolean): boolean;
    setWindowSize(width: number, height: number): boolean;
    // Text input (gap unit 18): textInputActive(true/false) records
    // whether this window has a focused text field, so the
    // compositor forwards Ctrl+arrows as word jumps instead of
    // snapping the window. Deduped in C++; false when the bridge op
    // fails (no compositor is a false, never a throw).
    textInputActive(active: boolean): boolean;
    closeApp(): boolean;
    // Window header: false only when the app opted out in its
    // manifest ("window": {"header": false}) and the compositor
    // honored it — the app then draws its own window controls
    // (traffic lights) and drag area. True when the compositor
    // draws the header (the default, and the fallback when the
    // compositor refuses the opt-out).
    windowHeader: boolean;
    // Window state (app windows only): minimize hides the window
    // (a dock click restores it through the focus path); maximize /
    // unmaximize ask the compositor. Headered windows get these
    // from the compositor frame; headerless windows drive them
    // from their own controls. startWindowMove begins an
    // interactive move grab — call it from a press handler on
    // the app's drag area (it carries the last press serial).
    // Fullscreen entry is compositor-only after S1 (frame ▢
    // button or frame title-bar double-click); unfullscreenApp
    // is the fullscreen EXIT, used by Esc and by the top-edge
    // reveal's exit button. windowState
    // is the host's tracked state ("normal" | "maximized"); the
    // renderer subscribes via onWindowState and re-renders the
    // title bar when it changes. The event carries the full
    // 4-tuple: the string plus fullscreen (the compositor's
    // FULLSCREEN state), active (keyboard focus — false while
    // another window or the shell has focus), and topEdge (the
    // pointer is at the top edge while fullscreen, so the window
    // controls are revealed).
    minimizeApp(): boolean;
    maximizeApp(): boolean;
    unmaximizeApp(): boolean;
    startWindowMove(): boolean;
    fullscreenApp(): boolean;
    unfullscreenApp(): boolean;
    windowState: string;
    onWindowState(
      fn: (ev: {
        state: string;
        fullscreen: boolean;
        active: boolean;
        topEdge: boolean;
      }) => void,
    ): void;
    // Genesis shell follow-ups (pin 79f20e41): the shell/app
    // consumers for the compositor capabilities merged in
    // Genesis #76/#78/#80/#81/#83/#84. False / "" when the shape
    // is bad or the compositor cannot be reached (never a
    // throw).
    // Menu appearance, instant-apply: mode ("light"|"dark") +
    // accent "#RRGGBB"; Genesis re-renders even an open menu.
    setMenuAppearance(mode: string, accent: string): boolean;
    // Placement policy ("cascade"|"center"): where new windows
    // land; remembered per-app locations restore regardless.
    setPlacementPolicy(policy: string): boolean;
    // Context menus: register this session's right-click menu
    // (Genesis opens it at the pointer on a frame/desktop
    // right-click); picks arrive via onMenuPick with
    // menu "context". With none registered, Genesis broadcasts
    // the request instead — onContextMenuRequested receives
    // {session, appId, x, y} (both empty = the bare desktop);
    // answer with openMenu({items, x, y}) or ignore it.
    registerContextMenu(items: SevynMenuItem[]): boolean;
    onContextMenuRequested(
      fn: (ev: { session: string; appId: string; x: number; y: number }) => void,
    ): void;
    // Backdrop blur regions for shell surfaces: Genesis blurs
    // what is behind the output-space rect (dock pill, top
    // bar). clearBackdropBlur removes a region by id.
    setBackdropBlur(
      id: string,
      x: number,
      y: number,
      w: number,
      h: number,
      radius: number,
      output?: string,
    ): boolean;
    clearBackdropBlur(id: string): boolean;
    // Primary-output switch: Genesis re-homes its primary and
    // this host re-homes its layer surface onto the same
    // output. False when Genesis refuses (unknown output).
    setDisplayPrimary(output: string): boolean;
    // Lock subscription: subscribeLockState returns the current
    // locked state (false also when unreachable — the snapshot
    // event is the truth); onLockStateChanged receives
    // {locked, reason} for the snapshot and every transition.
    subscribeLockState(): boolean;
    onLockStateChanged(fn: (ev: { locked: boolean; reason: string }) => void): void;
    // Tiling mode (persistent, per workspace): both return the
    // bridge reply JSON (tiling + current + windows), "" on
    // failure.
    setTilingMode(enabled: boolean, index?: number): string;
    getTilingState(index?: number): string;
    // Server-initiated drag (drag-start): drag items OUT of
    // this surface while the press is held. Genesis owns the
    // payload; onServerDragEvent reports {event, mime?,
    // action?} (drag-accepted/action/dropped/cancelled/
    // finished) — payload bytes never come back.
    startServerDrag(items: { mime: string; data: string }[], actions: string[]): boolean;
    onServerDragEvent(
      fn: (ev: { event: string; mime?: string; action?: string }) => void,
    ): void;
    // App global shortcuts (portal shape): bind replaces this
    // app's set and returns the per-shortcut results JSON (""
    // when refused — including a missing "global-shortcuts"
    // manifest permission, the install-time consent). list
    // returns every binding; unbind removes one of this app's
    // (or all with no id); revokeGlobalShortcut is the shell's
    // consent-surface removal of another session's binding
    // (shell only). Activations forward only to the owning app
    // via onGlobalShortcut {id, trigger, activated}.
    bindGlobalShortcuts(
      shortcuts: { id: string; description: string; trigger: string }[],
    ): string;
    listGlobalShortcuts(): string;
    unbindGlobalShortcuts(id?: string): string;
    revokeGlobalShortcut(session: string, id: string): string;
    onGlobalShortcut(
      fn: (ev: { id: string; trigger: string; activated: boolean }) => void,
    ): void;
    log(msg: string): void;
  };
}
