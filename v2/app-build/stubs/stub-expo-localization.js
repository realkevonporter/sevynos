// SevynOS — expo-localization: real Intl/host locale, honest nulls.
//
// Locale source, in order: Sevyn.locale (future host field), the
// OS settings (`sevyn settings get language` / `region` — the same
// settings onboarding writes and I18nManager reads), then the
// runtime's Intl default locale. Everything else is derived from
// that tag with Intl itself: decimal/grouping separators from
// NumberFormat parts, calendar/hour-cycle/time-zone from
// DateTimeFormat, first weekday and text direction from Intl.Locale
// where available. The old stub hardcoded "."/"," separators,
// metric/celsius, uses24hourClock:true and firstWeekday:1 for every
// locale on Earth; a field Intl cannot answer now reports null
// instead of a plausible wrong value.
//
// Currency/measurement/temperature follow CLDR region facts for the
// regions in the tables below; an unlisted region reports null
// rather than guessing (a host Sevyn.currencyCode etc. wins).
"use strict";

function host() {
  return typeof Sevyn !== "undefined" && Sevyn ? Sevyn : {};
}
function str(v) {
  return typeof v === "string" && v ? v : null;
}

// Sync `sevyn settings get <key>` read (the Appearance/I18nManager
// pattern), cached briefly because locale getters sit on render
// paths and must not fork the CLI every call. Null off-host or when
// the host refuses (no cli.exec permission).
const settingCache = new Map();
function readSetting(key) {
  const now = Date.now();
  const cached = settingCache.get(key);
  if (cached && now - cached.at < 5000) return cached.value;
  let value = null;
  const h = host();
  if (typeof h.exec === "function") {
    try {
      const raw = String(h.exec("sevyn settings get " + key) || "");
      const nl = raw.indexOf("\n");
      const code = nl >= 0 ? parseInt(raw.slice(0, nl), 10) : -1;
      const out = nl >= 0 ? raw.slice(nl + 1) : "";
      const match = out.match(new RegExp("(?:^|\\s)" + key + "[=:][ ]?([^\\s]+)"));
      if (code === 0 && match) value = match[1];
    } catch {}
  }
  settingCache.set(key, { at: now, value });
  return value;
}

function intlLocale() {
  try {
    if (typeof Intl !== "undefined" && Intl.DateTimeFormat)
      return str(Intl.DateTimeFormat().resolvedOptions().locale);
  } catch {}
  return null;
}

// The effective BCP 47 tag, or null when nothing knows it. The OS
// language setting may be a bare language ("en"); the region
// setting ("US") completes it when the tag carries no region.
function localeTag() {
  const h = host();
  let tag = str(h.locale) || readSetting("language") || intlLocale();
  if (!tag) return null;
  tag = tag.replace(/_/g, "-");
  const region = str(h.region) || readSetting("region");
  if (region && !/-[A-Za-z]{2}($|-)/.test(tag) && /^[A-Za-z]{2}$/.test(region))
    tag = tag + "-" + region.toUpperCase();
  return tag;
}

const RTL_LANGUAGES = ["ar", "he", "fa", "ur", "ps", "sd", "ug", "yi", "dv", "ckb"];

// CLDR region -> currency, common regions only. Unlisted = null.
const REGION_CURRENCY = {
  US: "USD",
  JM: "JMD",
  GB: "GBP",
  CA: "CAD",
  AU: "AUD",
  NZ: "NZD",
  JP: "JPY",
  CN: "CNY",
  IN: "INR",
  KR: "KRW",
  BR: "BRL",
  MX: "MXN",
  ZA: "ZAR",
  NG: "NGN",
  KE: "KES",
  GH: "GHS",
  TT: "TTD",
  BB: "BBD",
  BS: "BSD",
  BZ: "BZD",
  GY: "GYD",
  HT: "HTG",
  DO: "DOP",
  PA: "PAB",
  CH: "CHF",
  SE: "SEK",
  NO: "NOK",
  DK: "DKK",
  PL: "PLN",
  CZ: "CZK",
  HU: "HUF",
  RO: "RON",
  TR: "TRY",
  RU: "RUB",
  UA: "UAH",
  IL: "ILS",
  AE: "AED",
  SA: "SAR",
  EG: "EGP",
  MA: "MAD",
  SG: "SGD",
  HK: "HKD",
  TW: "TWD",
  TH: "THB",
  VN: "VND",
  PH: "PHP",
  ID: "IDR",
  MY: "MYR",
  AR: "ARS",
  CL: "CLP",
  CO: "COP",
  PE: "PEN",
  VE: "VES",
  IS: "ISK",
  HR: "EUR",
  DE: "EUR",
  FR: "EUR",
  ES: "EUR",
  IT: "EUR",
  NL: "EUR",
  BE: "EUR",
  AT: "EUR",
  IE: "EUR",
  PT: "EUR",
  FI: "EUR",
  GR: "EUR",
  SK: "EUR",
  SI: "EUR",
  EE: "EUR",
  LV: "EUR",
  LT: "EUR",
  LU: "EUR",
  MT: "EUR",
  CY: "EUR",
};
// CLDR: Fahrenheit regions; every other known region is Celsius.
const FAHRENHEIT_REGIONS = new Set(["US", "BS", "KY", "LR", "PW", "FM", "MH"]);

function separators(tag) {
  try {
    const parts = new Intl.NumberFormat(tag).formatToParts(1234567.89);
    const decimal = parts.find((p) => p.type === "decimal");
    const group = parts.find((p) => p.type === "group");
    return {
      decimalSeparator: decimal ? decimal.value : null,
      digitGroupingSeparator: group ? group.value : null,
    };
  } catch {
    return { decimalSeparator: null, digitGroupingSeparator: null };
  }
}

function currencySymbol(tag, currencyCode) {
  if (!currencyCode) return null;
  try {
    const parts = new Intl.NumberFormat(tag, {
      style: "currency",
      currency: currencyCode,
    }).formatToParts(1);
    const symbol = parts.find((p) => p.type === "currency");
    return symbol ? symbol.value : null;
  } catch {
    return null;
  }
}

function localeInfo(tag) {
  const empty = {
    languageTag: null,
    languageCode: null,
    regionCode: null,
    scriptCode: null,
    currencyCode: null,
    currencySymbol: null,
    decimalSeparator: null,
    digitGroupingSeparator: null,
    textDirection: null,
    measurementSystem: null,
    temperatureUnit: null,
  };
  if (!tag) return empty;
  let languageCode = null;
  let regionCode = null;
  let scriptCode = null;
  let textDirection = null;
  try {
    const loc = new Intl.Locale(tag);
    languageCode = loc.language || null;
    regionCode = loc.region || null;
    scriptCode = loc.script || null;
    if (loc.textInfo && loc.textInfo.direction) textDirection = loc.textInfo.direction;
  } catch {
    const bits = tag.split("-");
    languageCode = bits[0] ? bits[0].toLowerCase() : null;
    const region = bits.find((b) => /^[A-Za-z]{2}$/.test(b) && b !== bits[0]);
    regionCode = region ? region.toUpperCase() : null;
  }
  if (!textDirection && languageCode)
    textDirection = RTL_LANGUAGES.includes(languageCode) ? "rtl" : "ltr";
  const h = host();
  const currencyCode =
    str(h.currencyCode) || (regionCode ? REGION_CURRENCY[regionCode] || null : null);
  const seps = separators(tag);
  return {
    languageTag: tag,
    languageCode,
    regionCode,
    scriptCode,
    currencyCode,
    currencySymbol: currencySymbol(tag, currencyCode),
    decimalSeparator: seps.decimalSeparator,
    digitGroupingSeparator: seps.digitGroupingSeparator,
    textDirection,
    measurementSystem:
      str(h.measurementSystem) ||
      (regionCode === "US"
        ? "us"
        : regionCode === "GB"
          ? "uk"
          : regionCode
            ? "metric"
            : null),
    temperatureUnit:
      str(h.temperatureUnit) ||
      (regionCode
        ? FAHRENHEIT_REGIONS.has(regionCode)
          ? "fahrenheit"
          : "celsius"
        : null),
  };
}

function calendarInfo(tag) {
  const h = host();
  let calendar = null;
  let timeZone = str(h.timeZone) || str(h.timezone);
  let uses24hourClock = null;
  try {
    if (typeof Intl !== "undefined" && Intl.DateTimeFormat) {
      const resolved = Intl.DateTimeFormat(tag || undefined, {
        hour: "numeric",
      }).resolvedOptions();
      calendar = str(resolved.calendar);
      if (!timeZone) timeZone = str(resolved.timeZone);
      if (resolved.hourCycle === "h23" || resolved.hourCycle === "h24")
        uses24hourClock = true;
      else if (resolved.hourCycle === "h11" || resolved.hourCycle === "h12")
        uses24hourClock = false;
      else if (typeof resolved.hour12 === "boolean") uses24hourClock = !resolved.hour12;
    }
  } catch {}
  // Intl week info: firstDay 1=Monday..7=Sunday. Expo firstWeekday:
  // 1=Sunday..7=Saturday. No week info = null, not a guessed 1.
  let firstWeekday = null;
  try {
    if (tag && typeof Intl !== "undefined" && Intl.Locale) {
      const loc = new Intl.Locale(tag);
      const week =
        typeof loc.getWeekInfo === "function" ? loc.getWeekInfo() : loc.weekInfo;
      if (week && typeof week.firstDay === "number")
        firstWeekday = (week.firstDay % 7) + 1;
    }
  } catch {}
  return { calendar, timeZone, uses24hourClock, firstWeekday };
}

function primary() {
  return localeInfo(localeTag());
}

module.exports = {
  get locale() {
    return primary().languageTag;
  },
  get locales() {
    return [primary()];
  },
  getLocales: () => [primary()],
  getCalendars: () => [calendarInfo(localeTag())],
  get isRTL() {
    return primary().textDirection === "rtl";
  },
  get region() {
    return primary().regionCode;
  },
  get timezone() {
    return calendarInfo(localeTag()).timeZone;
  },
  get currency() {
    return primary().currencyCode;
  },
  get decimalSeparator() {
    return primary().decimalSeparator;
  },
  get digitGroupingSeparator() {
    return primary().digitGroupingSeparator;
  },
  get measurementSystem() {
    return primary().measurementSystem;
  },
  get temperatureUnit() {
    return primary().temperatureUnit;
  },
};
Object.defineProperty(module.exports, "__esModule", { value: true });
