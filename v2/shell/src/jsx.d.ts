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
      BlurView: any;
    }
  }
}

declare global {
  interface SevynAppInfo {
    id: string;
    name: string;
    version: string;
    build?: number;
    color: string;
    glyph: string;
    system: boolean;
    protected: boolean;
    // Per-app single-instance flag (false = multi-instance:
    // Files, Terminal, Notes, Browser). Absent on old list lines.
    singleInstance: boolean;
    permissions: string[];
    // Installed bundle icon paths (absolute); absent when none.
    iconLight?: string;
    iconDark?: string;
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
    // commsd push feed (P4 Messages + notifications): subscribe to
    // the host's comms timeline feed — message events
    // ({kind:"comms-event", roomId, eventId, type, sender, body, ts})
    // and call-state events ({kind:"call-incoming"|"call-ended"|
    // "call-answered", callId, ...}). Gated by cli.exec; the
    // returned function unsubscribes. The overlay subscribes on
    // mount for the banner + Center; Messages subscribes for its
    // live thread updates (Comms.tsx).
    subscribeComms(
      fn: (ev: {
        kind?: string;
        roomId?: string;
        eventId?: string;
        type?: string;
        sender?: string;
        body?: string;
        ts?: number;
        callId?: string;
        peer?: string;
        video?: boolean;
        reason?: string;
      }) => void,
    ): () => void;
    // App identity (set by the host; the shell reads "shell" here).
    // Window size in pixels (set by the host from the real surface;
    // for the shell, the output's preferred mode — M9).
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
    // of the same "<exit-code>\n<output>" shape. The shell uses it
    // for the hourly time resync (#134 follow-up) so an NTP round
    // trip never blocks the shell's JS thread.
    execAsync(cmdline: string): Promise<string>;
    // Same run off the JS thread, with live output (P9b): onChunk is
    // called with each stdout chunk as it arrives (raw pipe reads,
    // not lines — the caller reassembles them), and the promise still
    // resolves with the same "<exit-code>\n<output>" shape when the
    // CLI exits. The AI sidebar uses it for chat turns so the
    // model's tokens render as they arrive.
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
    listApps(): SevynAppInfo[];
    // Launch an app; with a file path, the app opens that file
    // (a fresh host starts with --open <path>; a running
    // single-instance app gets it as EVENT OPEN). The shell only
    // ever launches without a file.
    launchApp(appId: string, filePath?: string): boolean;
    // Focus a running app (dock click on a running single-instance
    // app): appd raises its window. False when it is not running.
    focusApp(appId: string): boolean;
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
    // Launcher chord (C10 follow-up, Genesis #64): Genesis
    // broadcasts `launcher-requested` to every bridge connection
    // when the user presses Cmd+Space anywhere (the compositor
    // swallows the chord, so the focused app never sees it). The
    // host calls the handler with no argument. Only the shell
    // subscribes: it toggles the Launcher. The shell's own
    // Cmd+Space key handler (setContextMenuKeyHandler) is the
    // shell-focused path; this is the app-focused path.
    onLauncherRequested(fn: () => void): void;
    // Lock chord (gap unit 19): Genesis broadcasts
    // `lock-requested` to every bridge connection when the user
    // presses a lock chord anywhere (Ctrl-Cmd-Q or Super+L — the
    // compositor swallows the chord, so the focused app never sees
    // it). The host calls the handler with no argument. Only the
    // shell subscribes: until the lock screen lands (gap unit 33)
    // it only logs the request — the dispatch path, not the lock.
    onLockRequested(fn: () => void): void;
    // Screenshot key (gap unit 24): Genesis broadcasts
    // `screenshot-requested` when the user presses Print anywhere
    // (never while locked). No payload. Only the shell subscribes:
    // it runs unit 23's `sevyn screenshot`.
    onScreenshotRequested(fn: () => void): void;
    // Volume keys (gap unit 25): Genesis broadcasts `volume-key`
    // when the user presses an XF86 volume key anywhere (even
    // while locked); the host calls the handler with the
    // direction. Only the shell subscribes: it commits the step
    // to statusd + the hardware Master.
    onVolumeKey(fn: (key: "up" | "down" | "mute") => void): void;
    // Brightness keys (gap unit 27): Genesis broadcasts
    // `brightness-key` when the user presses an XF86 brightness
    // key anywhere (even while locked); the host calls the
    // handler with the direction. Only the shell subscribes: it
    // commits the step to statusd's backlight (unit 26).
    onBrightnessKey(fn: (key: "up" | "down") => void): void;
    // Displays (P5): the bridge display ops. getDisplayStatus
    // returns the compositor's `display-status` reply JSON as a
    // string (mode + outputs + modes); "" when the compositor
    // cannot be reached. setDisplayMode(mode, side) arms
    // mirror/extend; setDisplayOutput(output, w, h) sets a
    // secondary output's mode. Both return false when the shape is
    // bad or the bridge op fails. The shell uses them to apply the
    // remembered display prefs at startup (Settings owns the UI).
    getDisplayStatus(): string;
    setDisplayMode(mode: string, side: string): boolean;
    setDisplayOutput(output: string, w: number, h: number): boolean;
    // Workspaces (gap unit 34): the bridge workspace ops.
    // getWorkspaces returns the `workspace-list` reply JSON
    // (workspaces + current) as a string, "" when the compositor
    // cannot be reached; switchWorkspace(index) switches
    // (creating up to index) and returns the resulting reply
    // JSON, "" on failure. Genesis broadcasts no
    // workspace-changed event — the shell polls for its top-bar
    // indicator.
    getWorkspaces(): string;
    switchWorkspace(index: number): string;
    // Lock (P4): the idle auto-lock trigger's clock and guard.
    // getIdleSecs returns the longest idle time across outputs, in
    // seconds (the compositor's last-activity clock — every pointer,
    // key, and touch input resets it). -1 when the compositor
    // cannot be reached: the caller treats that as "unknown", never
    // as idle. isLocked returns the live session-locked state from
    // the bridge lock-status op: true/false when the bridge
    // answers, null when unreachable (unknown — never read it as
    // unlocked; no trigger may engage on a guess).
    getIdleSecs(): number;
    isLocked(): boolean | null;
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
    // Text clipboard: copy text onto the compositor selection.
    // True only when the copy landed (the Share dialog honours
    // the boolean instead of reporting a fake share).
    clipboardWrite(text: string): boolean;
    clipboardRead(): string;
    // Lock (P3, `sevyn-rn-host --lock` only): verify the entered
    // 6-digit code against the passcode record. Synchronous
    // (~100 ms: the hash runs in `sevyn lock verify-code`, forked
    // by the host). Returns {ok, retryAfter} — retryAfter is
    // seconds to wait before the next attempt is accepted (0 when
    // a fresh attempt is allowed); error is "record" when there is
    // no/corrupt record (fail closed, stays locked). The code is
    // never logged; the client never sees the salt or the hash.
    verifyPasscode(code: string): {
      ok: boolean;
      retryAfter: number;
      error?: string;
    };
    // Lock (P3): release the session lock and exit the lock client.
    // False outside --lock mode. The lock bundle calls this after
    // verifyPasscode says ok.
    unlock(): boolean;
    // True for `sevyn-rn-host --lock`, false for the shell/apps.
    isLock: boolean;
    // Status publish (P9a): SET one statusd key (fire-and-forget —
    // statusd broadcasts the new value to every subscriber,
    // including this process). The shell opens the AI overlay with
    // setStatus("ai.overlay", "open") and the overlay closes itself
    // with setStatus("ai.overlay", "closed"). False when statusd
    // cannot be reached.
    setStatus(key: string, value: string): boolean;
    // Overlay (P9a, `sevyn-rn-host --overlay` only): show/hide the
    // AI overlay surface (hiding detaches its buffer) and resize it
    // between the 360px sidebar strip and the whole output (the
    // sidebar's Full screen toggle). False outside overlay mode.
    setOverlayVisible(visible: boolean): boolean;
    setOverlayFullscreen(fullscreen: boolean): boolean;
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
    // Game controllers (optional: absent on builds without the
    // gamepad daemon/API — every caller guards with typeof, see
    // gamepad-nav.ts). gamepads()/getGamepadState(i) resolve to
    // ONE JSON line ({"gamepads":[{index, id, connected, battery,
    // buttons[17], axes[4]}]} / one pad, or an {ok:false,...}
    // line); they never reject. subscribeGamepad delivers
    // {type:"connected"|"disconnected"|"button"|"axis", index?,
    // button?, pressed?, value?} and returns an unsubscribe; it
    // throws when sevyn-gamepadd cannot be reached. Standard
    // mapping; battery is a percent when the pad reports one.
    gamepads?(): Promise<string>;
    getGamepadState?(index: number): Promise<string>;
    subscribeGamepad?(
      fn: (ev: {
        type: "connected" | "disconnected" | "button" | "axis";
        index?: number;
        id?: string;
        button?: number;
        axis?: number;
        value?: number;
        pressed?: boolean;
        raw: string;
      }) => void,
    ): () => void;
    log(msg: string): void;
  };
}
