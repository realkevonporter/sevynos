// SevynOS expo-localization: real Intl/host locale.
"use strict";
function locale() { const S=typeof Sevyn!=="undefined"?Sevyn:null; return (S&&S.locale)|| (typeof Intl!=="undefined"&&Intl.DateTimeFormat().resolvedOptions().locale) || "en-US"; }
function parts(tag) { try { const l=new Intl.Locale(tag); return {languageTag:tag,languageCode:l.language,regionCode:l.region||null,scriptCode:l.script||null,currencyCode:null,currencySymbol:null,decimalSeparator:".",digitGroupingSeparator:",",textDirection:["ar","he","fa","ur"].includes(l.language)?"rtl":"ltr",measurementSystem:"metric",temperatureUnit:"celsius"}; } catch { return {languageTag:tag,languageCode:"en",regionCode:"US",textDirection:"ltr"}; } }
const loc = parts(locale());
module.exports = { locale: loc.languageTag, locales:[loc], getLocales:()=>[parts(locale())], getCalendars:()=>[{calendar:"gregory",timeZone:(typeof Intl!=="undefined"&&Intl.DateTimeFormat().resolvedOptions().timeZone)||"UTC",uses24hourClock:true,firstWeekday:1}], isRTL: loc.textDirection==="rtl", region: loc.regionCode, timezone:(typeof Intl!=="undefined"&&Intl.DateTimeFormat().resolvedOptions().timeZone)||"UTC", currency: loc.currencyCode, decimalSeparator:".", digitGroupingSeparator:",", measurementSystem:"metric", temperatureUnit:"celsius" };
Object.defineProperty(module.exports,"__esModule",{value:true});
