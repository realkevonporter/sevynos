// SevynOS — expo-device: real host/hardware values or null.
//
// The old stub fabricated brand/manufacturer/modelName/modelId/
// deviceName ("Sevyn"/"SevynOS"), osVersion ("1.0"), deviceYearClass
// (the current year) and uptime (app uptime dressed as device
// uptime), and called a narrow window a PHONE. All gone.
//
// Real sources, in order: forward-compatible Sevyn.* host fields,
// then the machine's own data via `sevyn files cat` (the shell
// About path — DMI product/vendor, /proc/meminfo, /proc/uptime,
// /usr/share/sevyn/os-version, hostname), cached per launch for
// the static fields. Apps without cli.exec permission, and the
// off-host harness, get null for anything the host fields do not
// provide — never a guessed spec.
"use strict";

function host() {
  return typeof Sevyn !== "undefined" && Sevyn ? Sevyn : {};
}
function hostPresent() {
  return typeof Sevyn !== "undefined" && !!Sevyn;
}
function str(v) {
  return typeof v === "string" && v ? v : null;
}
function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// One sync `sevyn` CLI run: "<exit-code>\n<body>". Null off-host,
// on refusal or on a non-zero exit.
function execBody(cmdline) {
  const h = host();
  if (typeof h.exec !== "function") return null;
  try {
    const raw = String(h.exec(cmdline) || "");
    const nl = raw.indexOf("\n");
    if (nl < 0 || parseInt(raw.slice(0, nl), 10) !== 0) return null;
    const body = raw.slice(nl + 1).trim();
    return body === "" ? null : body;
  } catch {
    return null;
  }
}

const cache = {};
function cached(key, read) {
  if (!(key in cache)) cache[key] = read();
  return cache[key];
}
function readFile(path) {
  return cached("file:" + path, () => execBody("sevyn files cat " + path));
}

// DMI placeholder strings: the firmware's "no value" markers (same
// set the shell About popup filters).
const DMI_PLACEHOLDERS = new Set([
  "To be filled by O.E.M.",
  "Default string",
  "Not Applicable",
  "Not Specified",
  "None",
  "Unknown",
  "O.E.M.",
]);
function dmi(path) {
  const value = readFile(path);
  return value && !DMI_PLACEHOLDERS.has(value) ? value : null;
}

function totalMemory() {
  const h = host();
  const fromHost = num(h.totalMemory);
  if (fromHost !== null && fromHost > 0) return fromHost;
  const meminfo = readFile("/proc/meminfo");
  const m = meminfo && meminfo.match(/^MemTotal:\s*(\d+)\s*kB/m);
  return m ? parseInt(m[1], 10) * 1024 : null;
}

function deviceYearClass() {
  // No host year class exists yet; the current year (and the BIOS
  // date) are not a device year class.
  return num(host().deviceYearClass);
}

const DeviceType = { UNKNOWN: 0, PHONE: 1, TABLET: 2, DESKTOP: 3, TV: 4 };

function deviceType() {
  const h = host();
  const fromHost = num(h.deviceType);
  if (fromHost !== null) return fromHost;
  if (h.isPad) return DeviceType.TABLET;
  if (str(h.formFactor)) {
    const f = h.formFactor.toLowerCase();
    if (f === "phone") return DeviceType.PHONE;
    if (f === "tablet") return DeviceType.TABLET;
    if (f === "desktop") return DeviceType.DESKTOP;
    if (f === "tv") return DeviceType.TV;
    return DeviceType.UNKNOWN;
  }
  // Window width is not a form factor: a narrow desktop window is
  // not a phone. Only a clearly desktop-sized surface claims
  // DESKTOP (SevynOS is desktop-first today); anything smaller is
  // honestly UNKNOWN until the host reports a form factor.
  const w = num(h.screenWidth) || num(h.width) || 0;
  return w >= 900 ? DeviceType.DESKTOP : DeviceType.UNKNOWN;
}

async function uptimeSeconds() {
  const h = host();
  const fromHost = num(h.uptimeSeconds) !== null ? h.uptimeSeconds : num(h.uptime);
  if (fromHost !== null && fromHost >= 0) return Math.floor(fromHost);
  // /proc/uptime: "<seconds since boot> <idle seconds>". Read fresh
  // every call — uptime is the one field that must not be cached.
  let body = null;
  if (typeof h.execAsync === "function") {
    try {
      const raw = String((await h.execAsync("sevyn files cat /proc/uptime")) || "");
      const nl = raw.indexOf("\n");
      if (nl >= 0 && parseInt(raw.slice(0, nl), 10) === 0)
        body = raw.slice(nl + 1).trim();
    } catch {}
  }
  if (!body) body = execBody("sevyn files cat /proc/uptime");
  const m = body && body.match(/^(\d+(?:\.\d+)?)/);
  // Unknown uptime resolves null. App uptime is not device uptime
  // and is never reported as it.
  return m ? Math.floor(parseFloat(m[1])) : null;
}

module.exports = {
  get isDevice() {
    return hostPresent();
  },
  get brand() {
    return str(host().brand) || dmi("/sys/class/dmi/id/sys_vendor");
  },
  get manufacturer() {
    return str(host().manufacturer) || dmi("/sys/class/dmi/id/sys_vendor");
  },
  get modelName() {
    return str(host().modelName) || dmi("/sys/class/dmi/id/product_name");
  },
  get modelId() {
    return str(host().modelId);
  },
  get designName() {
    return str(host().designName);
  },
  get productName() {
    return str(host().productName);
  },
  get deviceName() {
    return str(host().deviceName) || readFile("/proc/sys/kernel/hostname");
  },
  // The OS really is SevynOS; its version is the image-stamped
  // os-version file (or a host field), else null — never "1.0".
  osName: "SevynOS",
  get osVersion() {
    return str(host().osVersion) || readFile("/usr/share/sevyn/os-version");
  },
  get osBuildId() {
    return str(host().osBuildId);
  },
  get osInternalBuildId() {
    return str(host().osInternalBuildId);
  },
  get osBuildFingerprint() {
    return str(host().osBuildFingerprint);
  },
  get platformApiLevel() {
    return num(host().platformApiLevel);
  },
  get deviceYearClass() {
    return deviceYearClass();
  },
  get totalMemory() {
    return totalMemory();
  },
  get supportedCpuArchitectures() {
    const archs = host().supportedCpuArchitectures;
    return Array.isArray(archs) && archs.length ? archs : null;
  },
  get deviceType() {
    return deviceType();
  },
  DeviceType,
  getDeviceTypeAsync: async () => deviceType(),
  getUptimeAsync: () => uptimeSeconds(),
  getDeviceYearClassAsync: async () => deviceYearClass(),
  getMaxMemoryAsync: async () => {
    // Max heap available to the app — not total RAM, so totalMemory
    // is never substituted for it.
    const v = num(host().maxMemory);
    return v !== null && v > 0 ? v : null;
  },
  // SevynOS has no root/jailbreak state to probe (the user owns the
  // machine; God Mode is a consented capability, not a rooted
  // device), so false is the truthful answer, not a probe result.
  isRootedExperimentalAsync: async () => {
    const v = host().isRooted;
    return typeof v === "boolean" ? v : false;
  },
};
Object.defineProperty(module.exports, "__esModule", { value: true });
