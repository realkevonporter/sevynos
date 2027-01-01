// SevynOS v2 — P3 Launcher (Spotlight search + Launchpad grid).
//
// Two modes in one overlay, opened from the top-bar search icon or
// Cmd+Space (Shell.tsx owns the open/closed state and the chord;
// this component owns the query, the highlight, and the mode).
//   - Spotlight: a centered panel at the top ~20% of the surface,
//     600 wide, searching the whole system — apps, settings, files,
//     actions — in that fixed group order. Enter activates the
//     highlighted row (which starts at the top result); arrows move
//     it; Esc or a click-away closes.
//   - Grid: a full-screen overlay of app tiles (the Launchpad,
//     and the tablet UI — the tablet auto-select waits on a
//     form-factor signal that does not exist yet, so v1 ships both
//     modes on desktop with Spotlight the default). Typing filters
//     the grid by app name; tapping a tile launches it. NO panel
//     (Kevon, 2027-01-01, mockup v2): the apps sit directly on a
//     blurred desktop background — a full-screen BlurView over
//     the wallpaper/desktop in this surface, the same real
//     backdrop blur the dock glass uses — with only a floating
//     Search pill at the top. Every installed app is here;
//     right-clicking one offers Add to Dock / Remove from Dock
//     (the shell owns the menu + pins), and dock-pinned apps
//     wear a green check badge.
//
// Search: searchSync runs on every keystroke (synchronous — apps +
// settings + actions, no I/O). The file walk is async and debounced
// ~250 ms, with a generation guard so a stale reply for an older
// query is discarded, never rendered. The shell has no setInterval —
// the debounce is a self-rescheduling setTimeout (the same shape as
// the shell's hourly time resync).

import * as React from "react";
import { View, Text, Pressable, Image, TextInput, ScrollView, BlurView } from "./host";
import type { ContextMenuEvent } from "../../rn/renderer/sevyn-renderer";
import { tokens } from "../../rn/renderer/tokens";
import {
  subscribeSurfaceSize,
  getSurfaceSizeSnapshot,
} from "../../rn/renderer/sevyn-renderer";
import { resolveAccent, typeStyle, appIconSizeFor } from "./theme";
import { bundleIconPath, iconPath } from "./Dock";
import {
  searchSync,
  searchFiles,
  type SearchResult,
  type SearchGroups,
} from "./launcher-search";
import type { ShellApp } from "./apps";
import type { ShellMode } from "./ControlCenter";
import { VectorIcon } from "./vector-icon";
import { gridMove, type GamepadNavAction } from "./gamepad-nav";

export const LAUNCHER_WIDTH = 600;

// The file walk debounce (ms). The shell has no setInterval, so this
// is a plain setTimeout re-armed on every keystroke.
const FILE_DEBOUNCE_MS = 250;
// Spotlight results area: fixed height, scrolled — the caps (apps 5,
// settings 4, files 8, actions 4) would otherwise run the panel off
// the surface.
const RESULTS_HEIGHT = 320;
// Grid geometry (mockup .launch-grid): 104px columns, 16px gaps,
// centred, scrollable. The tile is 72 (the mockup's app-icon
// scale); the column is wider so the name label fits under it.
const GRID_TILE = 72;
const GRID_GAP = 16;
const GRID_COLUMN = 104;
const GRID_SIDE_MARGIN = 48;

export interface LauncherProps {
  mode: ShellMode;
  accent: string;
  apps: ShellApp[];
  onLaunch(appId: string): void;
  onLaunchFile(path: string): void;
  // Settings deep-link (gap unit 20): the pane id from the search
  // index — Shell sets the `settings.section` status key, then
  // launches Settings, which selects that pane.
  onLaunchSetting(pane: string): void;
  onAction(actionId: string): void;
  onClose(): void;
  initialMode: "spotlight" | "grid";
  // Dock pins (Kevon, 2027-01-01): pinned app ids wear the
  // green check badge in the grid; right-clicking a grid tile
  // or an app search row forwards here — the shell opens the
  // Genesis Add/Remove-from-Dock menu (it owns the pins).
  pinnedIds?: string[];
  onAppContextMenu?(appId: string, ev: ContextMenuEvent): void;
  // Game-controller navigation (gamepad-nav.ts): the shell owns
  // the one subscription and forwards actions here while the
  // launcher is open. The launcher registers its handler in this
  // ref on every render (live highlight/view closures) and clears
  // it on unmount; returning true means the action was consumed.
  gamepadNavRef?: React.MutableRefObject<((action: GamepadNavAction) => boolean) | null>;
}

const EMPTY_GROUPS: SearchGroups = { apps: [], files: [], settings: [], actions: [] };

// One tile's face (monogram + real icon), the Dock's tileFace
// pattern: the app's flat colour under its staged icon PNG — a
// missing file draws nothing, so the monogram shows. tileFace
// itself lives in Dock.tsx (not exported); this mirrors it.
function tileFace(
  app: ShellApp,
  ts: number,
  mode: ShellMode = "dark",
): React.ReactElement {
  const radius = appIconSizeFor(ts).iconRadius;
  return (
    <View
      style={{
        width: ts,
        height: ts,
        backgroundColor: app.color,
        borderRadius: radius,
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <Text
        style={{
          fontSize: Math.max(16, Math.round(ts * 0.44)),
          fontWeight: "bold",
          color: "#ffffff",
          textAlign: "center",
        }}
      >
        {app.glyph}
      </Text>
      <Image
        source={iconPath(app.id, mode)}
        style={{
          position: "absolute",
          left: -Math.round(ts * 0.06),
          top: -Math.round(ts * 0.06),
          width: Math.round(ts * 1.12),
          height: Math.round(ts * 1.12),
        }}
      />
      {bundleIconPath(app, mode) ? (
        <Image
          source={bundleIconPath(app, mode) as string}
          style={{
            position: "absolute",
            left: -Math.round(ts * 0.06),
            top: -Math.round(ts * 0.06),
            width: Math.round(ts * 1.12),
            height: Math.round(ts * 1.12),
          }}
        />
      ) : null}
    </View>
  );
}

export function Launcher(props: LauncherProps): React.ReactElement {
  const { mode, accent, apps } = props;
  const palette = tokens.color[mode];
  // The highlighted row uses the accent FILL — never the accent
  // NAME: the host painter only accepts #hex / rgb() / rgba()
  // (theme.resolveAccent; the P2 Control Center volume-fill bug).
  const accentFill = resolveAccent(accent, mode).fill;
  const accentOnFill = resolveAccent(accent, mode).onFill;
  const size = React.useSyncExternalStore(subscribeSurfaceSize, getSurfaceSizeSnapshot);

  const [view, setView] = React.useState<"spotlight" | "grid">(props.initialMode);
  const [query, setQuery] = React.useState("");
  const [fileResults, setFileResults] = React.useState<SearchResult[]>([]);
  const [highlight, setHighlight] = React.useState(0);
  // Grid keyboard highlight (Slice 2): arrows move it through the
  // filtered tiles, Enter launches it — the grid is fully
  // keyboard-drivable like Spotlight, not tap-only.
  const [gridHighlight, setGridHighlight] = React.useState(0);
  // The file-walk generation: only the latest query's reply may
  // land. The timer is re-armed on every keystroke (debounce).
  const generationRef = React.useRef(0);
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== undefined) clearTimeout(timerRef.current);
    };
  }, []);

  // Synchronous search on every keystroke (apps + settings +
  // actions); the file group comes from the debounced walk below.
  const groups: SearchGroups = React.useMemo(() => {
    if (query.trim() === "") return EMPTY_GROUPS;
    const sync = searchSync(query, apps);
    return { ...sync, files: fileResults };
  }, [query, apps, fileResults]);
  // Fixed group order: Apps, Settings, Files, Actions.
  const flat: SearchResult[] = [
    ...groups.apps,
    ...groups.settings,
    ...groups.files,
    ...groups.actions,
  ];
  const flatRef = React.useRef(flat);
  flatRef.current = flat;

  // Debounced file walk: a stale reply (an older query's timer
  // firing late, or its exec resolving after a newer query) is
  // discarded by the generation check, never rendered.
  React.useEffect(() => {
    if (timerRef.current !== undefined) clearTimeout(timerRef.current);
    if (query.trim() === "") {
      setFileResults([]);
      return;
    }
    const gen = ++generationRef.current;
    timerRef.current = setTimeout(() => {
      void searchFiles(query, (cmd) => Sevyn.execAsync(cmd))
        .then((rows) => {
          if (mountedRef.current && generationRef.current === gen) {
            setFileResults(rows);
          }
        })
        .catch(() => {
          if (mountedRef.current && generationRef.current === gen) {
            setFileResults([]);
          }
        });
    }, FILE_DEBOUNCE_MS);
    return () => {
      if (timerRef.current !== undefined) clearTimeout(timerRef.current);
    };
  }, [query]);

  // The highlight starts at the top result — reset whenever the
  // query or the (async) file results change the list.
  React.useEffect(() => {
    setHighlight(0);
    setGridHighlight(0);
  }, [query, fileResults]);

  // The grid filters by app name (case-insensitive substring); an
  // empty query shows every app.
  const gridQuery = query.trim().toLowerCase();
  const gridApps =
    gridQuery === ""
      ? apps
      : apps.filter((a) => a.name.toLowerCase().includes(gridQuery));
  const gridPerRow = Math.max(
    1,
    Math.floor((size.width - 2 * GRID_SIDE_MARGIN + GRID_GAP) / (GRID_COLUMN + GRID_GAP)),
  );

  function activate(r: SearchResult): void {
    if (r.kind === "app") props.onLaunch(r.id);
    else if (r.kind === "file") props.onLaunchFile(r.id);
    else if (r.kind === "setting") {
      // A result without a pane (never from the current index)
      // still opens Settings — on its default pane.
      if (r.pane) props.onLaunchSetting(r.pane);
      else props.onLaunch("settings");
    } else props.onAction(r.id);
    props.onClose();
  }

  function activateHighlighted(): void {
    if (view === "grid") {
      const app = gridApps[Math.min(gridHighlight, gridApps.length - 1)];
      if (app) {
        props.onLaunch(app.id);
        props.onClose();
      }
      return;
    }
    const r = flatRef.current[highlight];
    if (r) activate(r);
  }

  function moveHighlight(delta: number): void {
    if (view === "grid") {
      // Down/Up move a whole row in the grid.
      setGridHighlight((h) => {
        const n = gridApps.length;
        if (n === 0) return 0;
        return Math.max(0, Math.min(n - 1, h + delta * gridPerRow));
      });
      return;
    }
    setHighlight((h) => {
      const n = flatRef.current.length;
      if (n === 0) return 0;
      return Math.max(0, Math.min(n - 1, h + delta));
    });
  }

  // Controller navigation, the keyboard model with a pad: dpad
  // moves the same highlight the arrows move (left/right step one
  // tile in the grid; in Spotlight they flip Search ↔ Grid, the
  // segmented toggle), A is Enter, B is Esc. Guide is the shell's
  // toggle and is never consumed here.
  if (props.gamepadNavRef) {
    props.gamepadNavRef.current = (action: GamepadNavAction): boolean => {
      switch (action) {
        case "up":
        case "down":
          moveHighlight(action === "up" ? -1 : 1);
          return true;
        case "left":
        case "right":
          if (view === "grid") {
            setGridHighlight((h) => gridMove(h, action, gridPerRow, gridApps.length));
          } else {
            setView(action === "right" ? "grid" : "spotlight");
          }
          return true;
        case "select":
          activateHighlighted();
          return true;
        case "back":
          props.onClose();
          return true;
        default:
          return false;
      }
    };
  }
  React.useEffect(
    () => () => {
      if (props.gamepadNavRef) props.gamepadNavRef.current = null;
    },
    // The ref object is the shell's, stable across renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // The shared search field (both modes): the same TextInput, so
  // focus survives the Spotlight ↔ Grid toggle. Arrows move the
  // highlight (the P1 Terminal pattern), Enter activates the
  // highlighted row, Esc closes.
  const searchField = (
    <View
      style={{
        flexDirection: "row",
        height: 48,
        borderRadius: 10,
        backgroundColor: palette.sunken,
        paddingLeft: 16,
        paddingRight: 16,
        alignItems: "center",
      }}
    >
      <VectorIcon
        name="search"
        size={18}
        color={palette.textSecondary}
        style={{ marginRight: 10 }}
      />
      <TextInput
        testID="launcher-search-input"
        value={query}
        onChangeText={setQuery}
        onSubmitEditing={activateHighlighted}
        onArrowUp={() => moveHighlight(-1)}
        onArrowDown={() => moveHighlight(1)}
        onEscape={props.onClose}
        placeholder="Search apps, files, and more…"
        autoFocus
        style={{
          flex: 1,
          height: 48,
          fontSize: 17,
          color: palette.textPrimary,
        }}
      />
    </View>
  );

  // The grid's floating Search pill (mockup v2): glass over the
  // blurred background, centred placeholder, no panel and no
  // mode toggle — the grid IS the app launcher. Same handlers
  // as the Spotlight field (arrows/Enter/Esc); typing filters
  // the grid by app name.
  const gridSearchPill = (
    <View
      style={{
        flexDirection: "row",
        height: 48,
        borderRadius: 24,
        backgroundColor: mode === "light" ? "#ffffffb3" : "#ffffff2e",
        borderWidth: 1,
        borderColor: mode === "light" ? "#00000026" : "#ffffff40",
        paddingLeft: 20,
        paddingRight: 20,
        alignItems: "center",
      }}
    >
      <TextInput
        testID="launcher-search-input"
        value={query}
        onChangeText={setQuery}
        onSubmitEditing={activateHighlighted}
        onArrowUp={() => moveHighlight(-1)}
        onArrowDown={() => moveHighlight(1)}
        onEscape={props.onClose}
        placeholder="Search apps"
        autoFocus
        style={{
          flex: 1,
          height: 48,
          fontSize: 17,
          textAlign: "center",
          color: mode === "light" ? palette.textPrimary : "#ffffff",
        }}
      />
    </View>
  );

  // Segmented Spotlight ↔ Grid toggle (the Control Center's
  // segmented shape: a sunken well, the active segment raised).
  const modeToggle = (
    <View
      style={{
        flexDirection: "row",
        height: 32,
        marginTop: 8,
        borderRadius: 8,
        backgroundColor: palette.sunken,
        padding: 2,
      }}
    >
      {(["spotlight", "grid"] as const).map((m) => {
        const active = view === m;
        return (
          <Pressable
            key={m}
            testID={"launcher-toggle-" + m}
            onPress={() => setView(m)}
            style={{
              flex: 1,
              flexDirection: "row",
              justifyContent: "center",
              alignItems: "center",
              borderRadius: tokens.radii.button,
              backgroundColor: active ? palette.elevated : "transparent",
            }}
          >
            <VectorIcon
              name={m === "spotlight" ? "search" : "grid-outline"}
              size={15}
              color={active ? palette.textPrimary : palette.textSecondary}
              style={{ marginRight: 6 }}
            />
            <Text
              style={{
                ...typeStyle("body"),
                color: active ? palette.textPrimary : palette.textSecondary,
                fontWeight: active ? "bold" : "normal",
              }}
            >
              {m === "spotlight" ? "Search" : "Grid"}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );

  function rowIcon(r: SearchResult): React.ReactElement {
    if (r.kind === "app") {
      const app = apps.find((a) => a.id === r.id);
      if (app) return tileFace(app, 32, mode);
    }
    // Non-app rows: a vector glyph chip in the sunken well (no
    // staged icon exists for settings/actions; files carry no icon
    // beyond the folder/file kind in the result). App rows keep
    // their staged tile/monogram above.
    const icon =
      r.kind === "file"
        ? "document-outline"
        : r.kind === "setting"
          ? "settings-outline"
          : "flash-outline";
    return (
      <View
        style={{
          width: 32,
          height: 32,
          borderRadius: 8,
          backgroundColor: palette.sunken,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <VectorIcon name={icon} size={18} color={palette.textSecondary} />
      </View>
    );
  }

  function resultGroup(
    label: string,
    rows: SearchResult[],
    startIndex: number,
  ): React.ReactElement | null {
    if (rows.length === 0) return null;
    return (
      <View key={label}>
        <View style={{ height: 28, justifyContent: "center" }}>
          <Text
            style={{
              fontSize: 12,
              fontWeight: "bold",
              color: palette.textSecondary,
            }}
          >
            {label}
          </Text>
        </View>
        {rows.map((r, i) => {
          const index = startIndex + i;
          const active = index === highlight;
          return (
            <Pressable
              key={r.kind + ":" + r.id}
              testID={"launcher-result-" + r.kind + "-" + r.id}
              onPress={() => activate(r)}
              onContextMenu={
                r.kind === "app" && props.onAppContextMenu
                  ? (ev: ContextMenuEvent) => props.onAppContextMenu?.(r.id, ev)
                  : undefined
              }
              style={{
                flexDirection: "row",
                alignItems: "center",
                height: 44,
                paddingLeft: 12,
                paddingRight: 12,
                borderRadius: 8,
                backgroundColor: active ? accentFill : "transparent",
              }}
            >
              {rowIcon(r)}
              <View style={{ flex: 1, marginLeft: 12 }}>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: active ? accentOnFill : palette.textPrimary,
                  }}
                >
                  {r.title}
                </Text>
                <Text
                  style={{
                    ...typeStyle("subhead"),
                    color: active ? accentOnFill : palette.textSecondary,
                  }}
                >
                  {r.subtitle}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>
    );
  }

  // Spotlight results: the four groups in fixed order. Empty query
  // shows a hint (there are no recents to offer); a query with no
  // matches says so.
  const spotlightResults =
    query.trim() === "" ? (
      <Text
        style={{
          ...typeStyle("body"),
          color: palette.textSecondary,
          textAlign: "center",
          marginTop: 16,
        }}
      >
        Type to search apps, files, settings, and actions
      </Text>
    ) : flat.length === 0 ? (
      <Text
        style={{
          ...typeStyle("body"),
          color: palette.textSecondary,
          textAlign: "center",
          marginTop: 16,
        }}
      >
        {"No results for “" + query.trim() + "”"}
      </Text>
    ) : (
      <React.Fragment>
        {resultGroup("Apps", groups.apps, 0)}
        {resultGroup("Settings", groups.settings, groups.apps.length)}
        {resultGroup("Files", groups.files, groups.apps.length + groups.settings.length)}
        {resultGroup(
          "Actions",
          groups.actions,
          groups.apps.length + groups.settings.length + groups.files.length,
        )}
      </React.Fragment>
    );

  // Grid rows: chunked manually (no flexWrap — the rows are
  // deterministic, and the mock layout shares the shell's
  // explicit-geometry style), each row centered.
  const gridRows: ShellApp[][] = [];
  for (let i = 0; i < gridApps.length; i += gridPerRow) {
    gridRows.push(gridApps.slice(i, i + gridPerRow));
  }

  return (
    <React.Fragment>
      {/* Backdrop: click-away dismisses. The panel / grid content
          is a sibling after this, so taps on it do not hit the
          backdrop (plain Views emit no hit rect — only the panel's
          no-op Pressable and the tiles/fields swallow taps). */}
      <Pressable
        testID="launcher-backdrop"
        onPress={props.onClose}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: size.width,
          height: size.height,
        }}
      />
      {view === "spotlight" ? (
        <View
          style={{
            position: "absolute",
            top: Math.round(size.height * 0.2),
            left: (size.width - LAUNCHER_WIDTH) / 2,
            width: LAUNCHER_WIDTH,
            borderRadius: 12,
            backgroundColor: tokens.topbar.glass.edge[mode],
            padding: 1,
          }}
        >
          {/* The inner container is a Pressable with a no-op
              onPress (the Control Center pattern): a tap on the
              panel's dead space is swallowed here instead of
              falling through to the backdrop and dismissing it. */}
          <Pressable
            onPress={() => {}}
            style={{
              borderRadius: 11,
              backgroundColor: palette.surface,
              padding: 12,
            }}
          >
            {searchField}
            {modeToggle}
            <ScrollView style={{ height: RESULTS_HEIGHT, marginTop: 8 }}>
              {spotlightResults}
            </ScrollView>
          </Pressable>
        </View>
      ) : (
        // NO panel (Kevon, 2027-01-01, mockup v2): the apps sit
        // directly on a blurred desktop background. The BlurView
        // is the host painter's real backdrop blur over what this
        // surface already painted (wallpaper + desktop icons) —
        // the same mechanism as the dock glass — tinted so the
        // labels stay readable. Only the floating Search pill
        // floats above the grid.
        <BlurView
          testID="launcher-grid"
          intensity={80}
          tint={mode === "light" ? "light" : "dark"}
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            width: size.width,
            height: size.height,
            backgroundColor: mode === "light" ? "#ffffff8c" : "#0b1026b3",
          }}
        >
          {/* Explicit left/top (the Control Center pattern): the
              e2e mock's layout only honours `left` for absolute
              children — the real Yoga centres this the same way. */}
          <View
            style={{
              position: "absolute",
              top: 56,
              left: (size.width - 520) / 2,
              width: 520,
            }}
          >
            {gridSearchPill}
          </View>
          {/* Rows start below the pill (56 + 48 + 36 gap); each
              row is full-width with centred tiles, so no row
              depends on the parent's alignment. The grid scrolls
              — more apps than fit must not run off the surface. */}
          <ScrollView
            style={{
              position: "absolute",
              top: 140,
              left: 0,
              width: size.width,
              height: Math.max(0, size.height - 140),
            }}
          >
            {gridApps.length === 0 ? (
              <Text
                testID="launcher-grid-empty"
                style={{
                  ...typeStyle("body"),
                  color: mode === "light" ? palette.textSecondary : "#ffffff",
                  textAlign: "center",
                  marginTop: 24,
                }}
              >
                {"No apps match \u201c" + query.trim() + "\u201d"}
              </Text>
            ) : null}
            {gridRows.map((row, ri) => (
              <View
                key={ri}
                style={{
                  flexDirection: "row",
                  justifyContent: "center",
                  marginTop: ri === 0 ? 0 : 24,
                  width: size.width,
                }}
              >
                {row.map((app, i) => (
                  <Pressable
                    key={app.id}
                    testID={"launcher-grid-tile-" + app.id}
                    onPress={() => {
                      props.onLaunch(app.id);
                      props.onClose();
                    }}
                    onContextMenu={
                      props.onAppContextMenu
                        ? (ev: ContextMenuEvent) => props.onAppContextMenu?.(app.id, ev)
                        : undefined
                    }
                    style={{
                      width: GRID_COLUMN,
                      marginLeft: i === 0 ? 0 : GRID_GAP,
                      alignItems: "center",
                      paddingTop: 8,
                      paddingBottom: 8,
                      borderRadius: 12,
                      // Keyboard highlight ring (accent = selection,
                      // tokens accent.appliesTo).
                      borderWidth: ri * gridPerRow + i === gridHighlight ? 2 : 0,
                      borderColor: accentFill,
                      backgroundColor:
                        ri * gridPerRow + i === gridHighlight
                          ? mode === "light"
                            ? "#00000014"
                            : "#ffffff26"
                          : "transparent",
                    }}
                  >
                    {tileFace(app, GRID_TILE, mode)}
                    {/* Dock-pinned check badge (mockup v2): green
                        circle at the icon's top-right corner. */}
                    {(props.pinnedIds ?? []).includes(app.id) ? (
                      <View
                        style={{
                          position: "absolute",
                          left: (GRID_COLUMN + GRID_TILE) / 2 - 10,
                          top: 0,
                          width: 20,
                          height: 20,
                          borderRadius: 10,
                          backgroundColor: "#30d158",
                          justifyContent: "center",
                          alignItems: "center",
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: "bold",
                            color: "#ffffff",
                            textAlign: "center",
                          }}
                        >
                          {"\u2713"}
                        </Text>
                      </View>
                    ) : null}
                    <Text
                      style={{
                        marginTop: 8,
                        ...typeStyle("subhead"),
                        color: mode === "light" ? palette.textPrimary : "#ffffff",
                        textAlign: "center",
                      }}
                    >
                      {app.name}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ))}
          </ScrollView>
        </BlurView>
      )}
    </React.Fragment>
  );
}
