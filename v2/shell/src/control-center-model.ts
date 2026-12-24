// SevynOS v2 — Control Center pure model (Slice 2).
//
// The decisions the panel makes, separated from the rendering so
// they are unit-testable without the host: the six-accent order
// (tokens.json accent.accents, violet default first — the same set
// AppearanceStep offers), the Wi-Fi tile's state label, and the
// Airplane Mode transition plan.
//
// Airplane Mode has no single CLI verb: it is the composition of
// the two real radio verbs (`sevyn net wifi on|off`,
// `sevyn bt power on|off`). Turning it on remembers each radio's
// prior state (persisted by the panel in statusd keys, so closing
// the panel does not forget) and turns both off; turning it off
// restores exactly what was on — a radio the user had off before
// Airplane stays off. Manually turning a radio back on while
// Airplane is engaged disengages Airplane (the mockup's behaviour:
// setWifi(true)/setBt(true) clear state.plane).

export const CC_ACCENTS: readonly string[] = [
  "violet",
  "coral",
  "rose",
  "sky",
  "teal",
  "neutral",
];

export interface RadioStates {
  wifiOn: boolean;
  bluetoothOn: boolean;
}

export interface AirplanePlan {
  // The radio commands to run, in order. Only radios whose state
  // actually changes are commanded.
  wifi: "on" | "off" | null;
  bluetooth: "on" | "off" | null;
  // The prior state to persist when engaging (null when
  // disengaging — the saved state is consumed).
  savePrior: RadioStates | null;
}

export function airplanePlan(
  engage: boolean,
  current: RadioStates,
  savedPrior: RadioStates | null,
): AirplanePlan {
  if (engage) {
    return {
      wifi: current.wifiOn ? "off" : null,
      bluetooth: current.bluetoothOn ? "off" : null,
      savePrior: { ...current },
    };
  }
  // Disengage: restore the saved prior state. With nothing saved
  // (Airplane was engaged before this state existed, or the keys
  // were cleared) the honest restore is both radios on — the
  // pre-Airplane default a user expects from the toggle.
  const prior = savedPrior ?? { wifiOn: true, bluetoothOn: true };
  return {
    wifi: prior.wifiOn && !current.wifiOn ? "on" : null,
    bluetooth: prior.bluetoothOn && !current.bluetoothOn ? "on" : null,
    savePrior: null,
  };
}

// The Wi-Fi tile's state line: the SSID when associated (the
// mockup shows the network name), "On" when the radio is up but
// not associated, "Off" when the radio is down, "Unavailable"
// when there is no wireless interface at all (the status verb
// exits non-zero — never claim a state we could not read).
export function wifiTileLabel(
  radio: "on" | "off" | "unavailable" | "unknown",
  ssid: string | null,
  captive?: "yes" | "no" | "unknown",
): string {
  if (radio === "unavailable") return "Unavailable";
  if (radio === "off") return "Off";
  // Connected but behind a captive-portal sign-in: say so instead
  // of a bare SSID that implies working internet.
  if (ssid && captive === "yes") return "Sign-in required";
  if (ssid) return ssid;
  return radio === "on" ? "On" : "…";
}

// Focus tile state line (mockup: "On — toasts held").
export function focusTileLabel(on: boolean): string {
  return on ? "On — toasts held" : "Off";
}
