// SevynOS v2 M5 — About This SevynOS: the system information
// the About popup shows (M5-ABOUT-DECISION.md).
//
// Every field comes from the machine's ACTUAL data, read when the
// popup opens — never from a hardcoded spec (Kevon's photo showed
// his iMac, not the GF65). The shell can only run the `sevyn` CLI
// (Sevyn.exec) and read files through it (`sevyn files cat`), so
// the sources are /proc + /sys + the CLI's own verbs:
//
//   device name / description — /sys/class/dmi/id/product_name
//     (+ product_version); the GF65 reports its MSI model here.
//   processor — /proc/cpuinfo, first "model name" line.
//   graphics — /sys/class/drm/card0/device/vendor + device (PCI
//     ids); the vendor name comes from a three-entry table, the
//     device stays as its hex id — no invented model name.
//   memory — /proc/meminfo MemTotal.
//   startup disk — `sevyn files volumes`, the row mounted at /.
//   serial — /sys/class/dmi/id/product_serial.
//   OS version — /usr/share/sevyn/os-version (the file the image
//     build stamps the version into).
//
// A field that cannot be read is "Unknown" — never blank, never
// guessed. The description is the exception: an unknown
// description omits the subtitle line rather than displaying
// "Unknown" as if it were a description.
//
// The parsers are pure (text in, value out) so the shell e2e test
// can drive them through canned exec output; readAboutInfo is
// the only impure part (it calls Sevyn.exec).

export const ABOUT_UNKNOWN = "Unknown";

export interface AboutInfo {
  deviceName: string;
  // Null when the DMI version is absent/placeholder: the dialog
  // omits the subtitle line instead of showing "Unknown".
  deviceDescription: string | null;
  processor: string;
  graphics: string;
  memory: string;
  startupDisk: string;
  serial: string;
  osVersion: string;
}

// One `sevyn` CLI run: the output body, or null when the call
// fails (non-zero exit) or prints nothing. The exec output is
// "<exit-code>\n<body>" (see Shell.tsx readSetting).
export function execBody(cmdline: string): string | null {
  const raw = Sevyn.exec(cmdline);
  const nl = raw.indexOf("\n");
  if (nl < 0) return null;
  if (parseInt(raw.slice(0, nl), 10) !== 0) return null;
  const body = raw.slice(nl + 1).trim();
  return body === "" ? null : body;
}

// One `sevyn files cat` read: the file body, or null when the
// call fails or the file is empty.
export function readExecFile(path: string): string | null {
  return execBody("sevyn files cat " + path);
}

// DMI placeholder strings: the firmware's "no value" markers.
// Any of these (or an empty read) means the field is unknown.
const DMI_PLACEHOLDERS = new Set([
  "To be filled by O.E.M.",
  "Default string",
  "Not Applicable",
  "Not Specified",
  "None",
  "Unknown",
  "O.E.M.",
]);

export function parseDmi(text: string | null): string | null {
  if (text === null) return null;
  const value = text.trim();
  if (value === "" || DMI_PLACEHOLDERS.has(value)) return null;
  return value;
}

// /proc/cpuinfo: the first "model name" line's value.
export function parseCpuModel(cpuinfo: string | null): string {
  if (cpuinfo === null) return ABOUT_UNKNOWN;
  for (const line of cpuinfo.split("\n")) {
    const m = line.match(/^model name\s*:\s*(.+?)\s*$/);
    if (m) return m[1];
  }
  return ABOUT_UNKNOWN;
}

// /proc/meminfo: "MemTotal:  16384000 kB" -> "16 GB" (whole GB,
// the way macOS shows memory — no false precision).
export function parseMemTotal(meminfo: string | null): string {
  if (meminfo === null) return ABOUT_UNKNOWN;
  const m = meminfo.match(/^MemTotal:\s*(\d+)\s*kB/m);
  if (!m) return ABOUT_UNKNOWN;
  const gb = Math.round(parseInt(m[1], 10) / 1024 / 1024);
  return gb + " GB";
}

// PCI vendor ids the OS runs on (from pci.ids, the same table
// lspci uses — the id is hardware data, the name is its lookup).
const PCI_VENDORS: { [id: string]: string } = {
  "0x8086": "Intel",
  "0x10de": "NVIDIA",
  "0x1002": "AMD",
};

// The DRM render device: vendor name + hex device id. A device
// whose id is not in the table still shows honestly ("Graphics
// (1234:5678)") — the id is real data, not a guess.
export function parseGraphics(vendor: string | null, device: string | null): string {
  if (vendor === null) return ABOUT_UNKNOWN;
  const v = vendor.trim().toLowerCase();
  const name = PCI_VENDORS[v];
  const vendorHex = v.replace(/^0x/, "").toUpperCase();
  if (device === null) {
    return name !== undefined ? name + " Graphics" : "Graphics (" + vendorHex + ")";
  }
  const deviceHex = device.trim().toLowerCase().replace(/^0x/, "").toUpperCase();
  if (name !== undefined) return name + " Graphics (" + vendorHex + ":" + deviceHex + ")";
  return "Graphics (" + vendorHex + ":" + deviceHex + ")";
}

// `sevyn files volumes`: one "mount\tlabel\tremovable\tsize\tavail"
// line per volume. The startup disk is the row mounted at / — its
// label when it has one, else the mount point — plus its size.
export function parseStartupDisk(volumes: string | null): string {
  if (volumes === null) return ABOUT_UNKNOWN;
  for (const line of volumes.split("\n")) {
    const fields = line.split("\t");
    if (fields.length < 5 || fields[0] !== "/") continue;
    const label = fields[1].trim();
    const size = parseInt(fields[3], 10);
    const name = label === "" ? "/" : label;
    if (!Number.isFinite(size) || size <= 0) return name;
    return name + " (" + Math.round(size / 1e9) + " GB)";
  }
  return ABOUT_UNKNOWN;
}

// The os-version file's content, trimmed; null when unreadable.
export function parseOsVersion(text: string | null): string {
  if (text === null) return ABOUT_UNKNOWN;
  const value = text.trim();
  return value === "" ? ABOUT_UNKNOWN : value;
}

// Read every About field from the live machine. Called once,
// when the About item is picked — never on render (each read
// forks the CLI; eight forks on dialog open is cheap, eight per
// render is not).
export function readAboutInfo(): AboutInfo {
  const name = parseDmi(readExecFile("/sys/class/dmi/id/product_name"));
  const version = parseDmi(readExecFile("/sys/class/dmi/id/product_version"));
  const serial = parseDmi(readExecFile("/sys/class/dmi/id/product_serial"));
  return {
    deviceName: name ?? ABOUT_UNKNOWN,
    deviceDescription: version,
    processor: parseCpuModel(readExecFile("/proc/cpuinfo")),
    graphics: parseGraphics(
      readExecFile("/sys/class/drm/card0/device/vendor"),
      readExecFile("/sys/class/drm/card0/device/device"),
    ),
    memory: parseMemTotal(readExecFile("/proc/meminfo")),
    startupDisk: parseStartupDisk(execBody("sevyn files volumes")),
    serial: serial ?? ABOUT_UNKNOWN,
    osVersion: parseOsVersion(readExecFile("/usr/share/sevyn/os-version")),
  };
}
