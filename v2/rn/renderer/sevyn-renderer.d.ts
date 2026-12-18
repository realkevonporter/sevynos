// Type declarations for the Sevyn renderer (plain JS, ../renderer).
// The shell imports the renderer API from here; esbuild bundles the
// .js implementation.

export interface ScrollViewInstance {
  yogaId: number;
  contentWidth: number;
  contentHeight: number;
  scrollX: number;
  scrollY: number;
}

export function render(
  element: any,
  options?: { width?: number; height?: number; backgroundColor?: string },
): any;
export function update(element: any): any;
export function unmount(): void;
export function scrollBy(instance: ScrollViewInstance, dx: number, dy: number): void;
export function scrollTo(instance: ScrollViewInstance, x: number, y: number): void;
export function subscribeStatus(fn: () => void): () => void;
export function getStatusSnapshot(): { [key: string]: string };
export interface AppSnapshot {
  apps: {
    id: string;
    name: string;
    version: string;
    color: string;
    glyph: string;
    system: boolean;
    protected: boolean;
    permissions: string[];
    // Per-app single-instance flag (default true): a dock click on a
    // running single-instance app focuses it; a running multi-instance
    // app opens a new window instead.
    singleInstance: boolean;
    // Installed bundle icon paths (absolute); absent when none.
    iconLight?: string;
    iconDark?: string;
  }[];
  running: string[];
  lastEvent: { kind: string; id: string } | null;
  seq: number;
}
export function subscribeApps(fn: () => void): () => void;
export function getAppsSnapshot(): AppSnapshot;
// Window state store for useSyncExternalStore (title-bar ▢ / ❐,
// fullscreen, and the active/inactive dimming). topEdge is the S1
// top-edge reveal: while fullscreen the window controls are hidden
// until the pointer goes to the top edge, and only then do they
// appear (the revealed middle button exits fullscreen).
export interface WindowStateSnapshot {
  maximized: boolean;
  fullscreen: boolean;
  active: boolean;
  topEdge: boolean;
}
export function subscribeWindowState(fn: () => void): () => void;
export function getWindowStateSnapshot(): WindowStateSnapshot;
// Pointer-move subscribers. A listener
// receives {x, y} and returns true only when it changed state.
export interface PointerMoveEvent {
  x: number;
  y: number;
}
export function subscribePointerMove(
  fn: (ev: PointerMoveEvent) => boolean | void,
): () => void;
// Pointer-up subscribers (gap unit 14, audit #23). A listener is
// called on left-button release and on pointer-leave (a drag ending
// off-surface), receives the release position, and returns true only
// when it changed state — the renderer re-presents only then, the
// same contract as the move listeners. `left` (gap unit 15, audit
// #18) is true when the event is a leave, not a release, so a file
// drag can hand off to the compositor instead of committing a drop.
// A leave carries the last known position, so a listener that needs
// the position must remember it from the moves.
export interface PointerUpEvent {
  x: number;
  y: number;
  left?: boolean;
}
export function subscribePointerUp(
  fn: (ev: PointerUpEvent) => boolean | void,
): () => void;
// Drag-and-drop subscribers (gap unit 15, audit #18). The host
// forwards Wayland data-device drag events: another client's drag
// entering / moving over / leaving this surface, a drop landing
// with the file paths, and the end of a drag this client started.
// A listener returns true only when it changed state (the renderer
// re-presents only then); the return value also decides the host's
// protocol replies — true on enter accepts the offer, true on drop
// finishes it. `mimes` is the offered MIME list (enter only);
// `paths` is the dropped file paths (drop only); `dropped` says
// whether the drag this client started landed somewhere (dragend only).
export interface DragDropEvent {
  type: "enter" | "motion" | "leave" | "drop" | "dragend";
  x: number;
  y: number;
  mimes?: string[];
  paths?: string[];
  dropped?: boolean;
  // Incoming text (gap unit 16, audit #19): the dragged text, when
  // the offer carries "text/plain" — delivered on drop.
  text?: string;
  // The action the compositor chose for the drag (gap unit 16):
  // "move" deletes the source selection on dragend, "copy" (or
  // unknown) leaves it in place.
  action?: "move" | "copy";
}
export function subscribeDragDrop(fn: (ev: DragDropEvent) => boolean | void): () => void;
// Start a Wayland DnD drag carrying the given absolute paths (gap
// unit 15, audit #18). Returns false when there is no compositor
// drag to start (headless runs, or no data device). The optional
// label is the drag's display name — the host paints it on the
// drag-icon surface (PR 7).
export function startFileDrag(paths: string[], label?: string): boolean;
// Server drag (Genesis drag-start, pin 79f20e41): Genesis owns
// the payload while the press is held. False when refused /
// unreachable — fall back to startFileDrag. Outcome events via
// subscribeServerDrag ({event, mime?, action?}).
export function startServerDrag(
  items: { mime: string; data: string }[],
  actions: string[],
): boolean;
export interface ServerDragEvent {
  event: string;
  mime?: string;
  action?: string;
}
export function subscribeServerDrag(fn: (ev: ServerDragEvent) => void): () => void;
// Start a Wayland DnD drag carrying the given text (gap unit 16,
// audit #19). Same return contract as startFileDrag.
export function startTextDrag(text: string): boolean;
// Context-menu key handler (gap unit 9, audit #12). The open
// Control Center panel registers a handler that owns the
// navigation keys while it is mounted; handleKey offers each pressed
// key to it before the TextInput / focus keys. The handler receives
// the raw key event ({key: <linux keycode>, pressed: bool, ...}) and
// returns true when it consumed the key. Pass null (or a
// non-function) to unregister. (Genesis menus own their own keys
// since M6 — this slot is the Control Center's only.)
export interface ContextMenuKeyEvent {
  key: number;
  pressed: boolean;
  shift?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  super?: boolean;
  meta?: boolean;
}
export function setContextMenuKeyHandler(
  fn: ((ev: ContextMenuKeyEvent) => boolean) | null,
): void;
// App key handler (Browser redesign, 2026-12-07). The app owns its
// own shortcuts (Browser Ctrl+T/L/W/C); handleKey offers each
// pressed key to it after the focused TextInput had its chance.
// The handler receives the raw key event ({key: <linux keycode>,
// pressed: bool, ...}) and returns true when it consumed the key.
// Pass null (or a non-function) to unregister. An app must never
// call Sevyn.onKey itself — the host holds ONE key handler (the
// renderer's), so a second onKey call would replace it and break
// focus + TextInput keys.
export type AppKeyEvent = ContextMenuKeyEvent;
export function setAppKeyHandler(fn: ((ev: AppKeyEvent) => boolean) | null): void;
// A view's press handler (gap unit 13, audit #22). The renderer
// calls onPress with the modifier keys held at the moment of the
// press — a plain click, Ctrl/Cmd-click and Shift-click all arrive
// here, so the Files list can tell them apart. Keyboard activation
// (Tab+Enter / Space) passes the activating key's modifiers the
// same way. Declared here so TSX consumers get the event shape;
// the JSX intrinsics themselves are `any` (see apps/src/jsx.d.ts
// and shell/src/jsx.d.ts).
export interface PressEvent {
  nativeEvent: {
    shiftKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    // The pointer position at the moment of the press (gap unit 14,
    // audit #23: the marquee starts from an onPress). Present on
    // pointer presses only — keyboard activation (Tab+Enter / Space)
    // has no position, so a handler can tell the two apart by
    // whether these keys exist.
    x?: number;
    y?: number;
  };
}
export type PressHandler = (ev: PressEvent) => void;
// A view's right-click handler (gap unit 9, audit #12). The renderer
// calls it — instead of onPress — on a right-button press on the hit
// view, with the pointer position the menu anchors on. Views without
// it ignore a right-click. Declared here so TSX consumers get the
// event shape; the JSX intrinsics themselves are `any` (see
// apps/src/jsx.d.ts and shell/src/jsx.d.ts).
export interface ContextMenuEvent {
  nativeEvent: {
    x: number;
    y: number;
    button: number;
  };
}
export type ContextMenuHandler = (ev: ContextMenuEvent) => void;
// Surface-size store for useSyncExternalStore (the dock's
// shrink-to-fit); the snapshot is replaced on host resize.
export interface SurfaceSizeSnapshot {
  width: number;
  height: number;
}
export function subscribeSurfaceSize(fn: () => void): () => void;
export function getSurfaceSizeSnapshot(): SurfaceSizeSnapshot;
