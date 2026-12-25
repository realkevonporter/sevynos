// SevynOS Settings — game-controller helpers (Controllers pane +
// Bluetooth device typing).
//
// Two data sources, both guarded so a build without controller
// support reads as "unavailable", never a crash and never a fake
// pad:
//   - the RN API: Sevyn.gamepads() / Sevyn.getGamepadState(i)
//     resolve to one JSON line ({"gamepads":[{index, id,
//     connected, battery, buttons[17], axes[4]}]}), and
//     Sevyn.subscribeGamepad / the "sevynGamepad" DeviceEvent
//     carry connected/disconnected/button events (Settings.tsx
//     subscribes; this module reads). The daemon's own pad shape
//     (battery {level}, button_values/button_pressed/axis_values,
//     name beside id) is normalized here too, so the CLI list —
//     which relays the daemon JSON verbatim — reads the same;
//   - the CLI: `sevyn gamepad list` (exec pattern, ./cli.ts).
// Buttons are the W3C standard mapping (0 A … 12–15 dpad, 16
// Guide); axes are [leftX, leftY, rightX, rightY] in -1..1.

export interface GamepadButtonState {
  pressed: boolean;
  /** Analog value 0..1 (triggers); 1/0 for digital buttons. */
  value: number;
}

export interface GamepadState {
  index: number;
  /** Device name/id as the host reports it ("" when unknown). */
  id: string;
  connected: boolean;
  /** Percent 0..100, or null when the pad reports no battery. */
  battery: number | null;
  buttons: GamepadButtonState[];
  axes: number[];
}

export const GAMEPAD_BUTTON_NAMES: readonly string[] = [
  "A",
  "B",
  "X",
  "Y",
  "LB",
  "RB",
  "LT",
  "RT",
  "Back",
  "Start",
  "L3",
  "R3",
  "D-pad Up",
  "D-pad Down",
  "D-pad Left",
  "D-pad Right",
  "Guide",
];

/** Battery as a percent, or null. Accepts 0..100, 0..1, and the
 * daemon's {level: 0..1} object. */
export function normalizeBattery(raw: unknown): number | null {
  if (raw !== null && typeof raw === "object") {
    return normalizeBattery((raw as { level?: unknown }).level);
  }
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  const percent = raw <= 1 ? raw * 100 : raw;
  return Math.max(0, Math.min(100, Math.round(percent)));
}

/** "85%" / "Battery unknown" — never a guessed level. */
export function batteryLabel(battery: number | null): string {
  return battery === null ? "Battery unknown" : battery + "%";
}

function normalizeButtons(raw: unknown): GamepadButtonState[] {
  const out: GamepadButtonState[] = [];
  for (let i = 0; i < GAMEPAD_BUTTON_NAMES.length; i += 1) {
    const b = Array.isArray(raw) ? raw[i] : undefined;
    if (typeof b === "boolean") out.push({ pressed: b, value: b ? 1 : 0 });
    else if (typeof b === "number") {
      const value = Math.max(0, Math.min(1, b));
      out.push({ pressed: value > 0.5, value });
    } else if (b !== null && typeof b === "object") {
      const o = b as { pressed?: unknown; value?: unknown };
      const value =
        typeof o.value === "number"
          ? Math.max(0, Math.min(1, o.value))
          : o.pressed === true
            ? 1
            : 0;
      out.push({ pressed: o.pressed === true || value > 0.5, value });
    } else out.push({ pressed: false, value: 0 });
  }
  return out;
}

function normalizeAxes(raw: unknown): number[] {
  const out: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const a = Array.isArray(raw) ? raw[i] : undefined;
    out.push(
      typeof a === "number" && Number.isFinite(a) ? Math.max(-1, Math.min(1, a)) : 0,
    );
  }
  return out;
}

/** Normalize one raw pad object; null when it is not pad-shaped. */
export function normalizeGamepad(
  raw: unknown,
  fallbackIndex: number,
): GamepadState | null {
  if (raw === null || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  // Live values ride as buttons/axes arrays (RN API) or
  // button_values/button_pressed/axis_values (daemon STATE);
  // a bare buttons/axes NUMBER is the daemon descriptor's count,
  // not state — it normalizes to all-released, never a press.
  const buttons = Array.isArray(o.button_values)
    ? normalizeButtons(o.button_values)
    : normalizeButtons(o.buttons);
  if (Array.isArray(o.button_pressed)) {
    o.button_pressed.forEach((pressed, i) => {
      if (pressed === true && buttons[i]) {
        buttons[i] = { pressed: true, value: Math.max(buttons[i].value, 1) };
      }
    });
  }
  return {
    index: typeof o.index === "number" ? o.index : fallbackIndex,
    id:
      typeof o.name === "string" && o.name !== ""
        ? o.name
        : typeof o.id === "string"
          ? o.id
          : "",
    connected: o.connected !== false,
    battery: normalizeBattery(o.battery),
    buttons,
    axes: normalizeAxes(Array.isArray(o.axis_values) ? o.axis_values : o.axes),
  };
}

interface GamepadHost {
  gamepads?: unknown;
  getGamepadState?: unknown;
}

function gamepadHost(): GamepadHost | null {
  try {
    const host = (globalThis as { Sevyn?: unknown }).Sevyn;
    return host !== null && typeof host === "object" ? (host as GamepadHost) : null;
  } catch {
    return null;
  }
}

/** Whether the RN gamepad API exists on this build at all. */
export function gamepadApiAvailable(): boolean {
  const host = gamepadHost();
  return (
    host !== null &&
    (typeof host.gamepads === "function" || typeof host.getGamepadState === "function")
  );
}

/** Parse one API/daemon JSON reply into pads; null on ok:false
 * or a shape with no pad list. Accepts {"gamepads":[...]} (RN
 * API), {"pads":[...]} (daemon LIST, relayed by the CLI), a bare
 * array, and {"pad": {...}} / a bare pad (STATE). */
export function parseGamepadReply(raw: unknown): GamepadState[] | null {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) {
    return value
      .map((p, i) => normalizeGamepad(p, i))
      .filter((p): p is GamepadState => p !== null);
  }
  if (value === null || typeof value !== "object") return null;
  const o = value as Record<string, unknown>;
  if (o.ok === false) return null;
  if (Array.isArray(o.gamepads)) return parseGamepadReply(o.gamepads);
  if (Array.isArray(o.pads)) return parseGamepadReply(o.pads);
  if (o.pad !== undefined) {
    const pad = normalizeGamepad(o.pad, 0);
    return pad ? [pad] : null;
  }
  const pad = normalizeGamepad(o, 0);
  return pad && (typeof o.index === "number" || typeof o.id === "string") ? [pad] : null;
}

/**
 * Every pad the RN API reports, or null when the API is absent /
 * refused / threw — null (unavailable) is distinct from []
 * (available, no controller connected), and the pane words them
 * differently. The API resolves to one JSON line; a sync array
 * return (older shape) is accepted too.
 */
export async function readGamepadsFromApi(): Promise<GamepadState[] | null> {
  const host = gamepadHost();
  if (!host || typeof host.gamepads !== "function") return null;
  try {
    return parseGamepadReply(await (host.gamepads as () => unknown)());
  } catch {
    return null;
  }
}

/** One pad's live state from the API (null = absent/unavailable). */
export async function readGamepadStateFromApi(
  index: number,
): Promise<GamepadState | null> {
  const host = gamepadHost();
  if (host && typeof host.getGamepadState === "function") {
    try {
      const pads = parseGamepadReply(
        await (host.getGamepadState as (i: number) => unknown)(index),
      );
      if (pads !== null) return pads.find((p) => p.index === index) ?? pads[0] ?? null;
    } catch {
      return null;
    }
  }
  const pads = await readGamepadsFromApi();
  return pads?.find((p) => p.index === index) ?? null;
}

/**
 * Parse `sevyn gamepad list` output. The CLI ships in a parallel
 * slice, so this accepts the shapes the other `sevyn` verbs use:
 * the daemon JSON verbatim ({"ok":true,"pads":[...]}, or "no
 * gamepads connected"), plus key=value device lines (`gamepad
 * index=0 connected=yes battery=85 name=<rest>`) as a fallback.
 * Unparseable lines are skipped,
 * never invented into pads.
 */
export function parseGamepadList(out: string): GamepadState[] {
  const text = out.trim();
  if (text === "no gamepads connected") return [];
  if (text.startsWith("[") || text.startsWith("{")) {
    const pads = parseGamepadReply(text);
    if (pads !== null) return pads;
    // Fall through to the line parser.
  }
  const pads: GamepadState[] = [];
  for (const line of out.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const nameMatch = trimmed.match(/(?:^|\s)name=(.*)$/);
    const fields = nameMatch ? trimmed.slice(0, nameMatch.index) : trimmed;
    const field = (key: string): string | null =>
      fields.match(new RegExp("(?:^|\\s)" + key + "=([^\\s]+)"))?.[1] ?? null;
    const indexRaw =
      field("index") ?? trimmed.match(/^(?:gamepad|pad|device)\s+(\d+)\b/)?.[1];
    if (indexRaw === undefined || indexRaw === null) continue;
    const index = parseInt(indexRaw, 10);
    if (Number.isNaN(index)) continue;
    const batteryRaw = field("battery");
    pads.push({
      index,
      id: nameMatch ? nameMatch[1].trim() : (field("id") ?? ""),
      connected: field("connected") !== "no" && field("connected") !== "0",
      battery: batteryRaw === null ? null : normalizeBattery(parseFloat(batteryRaw)),
      buttons: normalizeButtons(undefined),
      axes: normalizeAxes(undefined),
    });
  }
  return pads;
}

/** Display name for a pad: its reported id, else "Controller N". */
export function gamepadDisplayName(pad: GamepadState): string {
  return pad.id.trim() !== "" ? pad.id.trim() : "Controller " + (pad.index + 1);
}

// --- Bluetooth device typing ---
//
// BlueZ reports an Icon per device (input-gaming for controllers,
// input-keyboard, audio-headset, …). `sevyn bt list` does not
// emit it yet (sevyn.c prints addr/paired/connected/name only —
// that file is another slice), so Settings parses an optional
// `icon=` field when the CLI grows one and otherwise falls back
// to name heuristics, labeled as such in the UI ("Controller ·
// by name") so a guess never reads as a reported type.

export type BluetoothDeviceKind =
  | "controller"
  | "keyboard"
  | "mouse"
  | "headset"
  | "speaker"
  | "phone"
  | "computer"
  | "unknown";

export interface BluetoothDeviceType {
  kind: BluetoothDeviceKind;
  /** True when BlueZ's Icon said so; false for a name heuristic. */
  confirmed: boolean;
  /** Row label, e.g. "Controller" / "Controller · by name". */
  label: string;
}

const ICON_KINDS: Record<string, BluetoothDeviceKind> = {
  "input-gaming": "controller",
  "input-keyboard": "keyboard",
  "input-mouse": "mouse",
  "input-tablet": "unknown",
  "audio-headset": "headset",
  "audio-headphones": "headset",
  "audio-speakers": "speaker",
  "audio-card": "speaker",
  phone: "phone",
  computer: "computer",
};

const KIND_LABELS: Record<BluetoothDeviceKind, string> = {
  controller: "Controller",
  keyboard: "Keyboard",
  mouse: "Mouse",
  headset: "Headset",
  speaker: "Speaker",
  phone: "Phone",
  computer: "Computer",
  unknown: "Bluetooth device",
};

// Controller name heuristics: the pads people actually pair.
// Deliberately specific — a generic "wireless" must not match.
const CONTROLLER_NAME =
  /xbox|dual ?sense|dual ?shock|wireless controller|pro controller|joy-?con|8bitdo|game ?pad|game ?controller|steam controller|stadia|nimbus|moga|ipega|gamesir|flydigi|backbone|razer kishi|nacon|scuf|elite controller|adaptive controller/i;

export function bluetoothDeviceType(device: {
  name: string;
  icon?: string;
}): BluetoothDeviceType {
  const iconKind = device.icon ? ICON_KINDS[device.icon] : undefined;
  if (iconKind && iconKind !== "unknown") {
    return { kind: iconKind, confirmed: true, label: KIND_LABELS[iconKind] };
  }
  if (CONTROLLER_NAME.test(device.name)) {
    return { kind: "controller", confirmed: false, label: "Controller · by name" };
  }
  return { kind: "unknown", confirmed: false, label: KIND_LABELS.unknown };
}

/** Ionicons glyph for a device kind (settings vector-icon). */
export function bluetoothKindIcon(kind: BluetoothDeviceKind): string {
  switch (kind) {
    case "controller":
      return "game-controller";
    case "keyboard":
      return "keypad-outline";
    case "mouse":
      return "navigate-outline";
    case "headset":
      return "headset";
    case "speaker":
      return "volume-high";
    case "phone":
      return "phone-portrait-outline";
    case "computer":
      return "desktop-outline";
    default:
      return "bluetooth";
  }
}
