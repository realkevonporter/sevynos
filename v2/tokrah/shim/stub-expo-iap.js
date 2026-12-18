// SevynOS — expo-iap honest reject (S1, 2026-12-18). No store /
// payment backend is wired to this module yet, so connect and
// finishTransaction reject instead of resolving as if a store session
// existed and a transaction was settled. Product/history lists are
// empty (no catalogue) and say so; disconnect resolves because there
// is genuinely nothing connected to tear down.
"use strict";
const { rejectUnsupported, warnUnsupported } = require("./unsupported.js");
module.exports = {
  getProductsAsync: () => {
    warnUnsupported("expo-iap.getProductsAsync() (no store catalogue)");
    return Promise.resolve([]);
  },
  requestPurchaseAsync: () => rejectUnsupported("expo-iap.requestPurchaseAsync()"),
  finishTransactionAsync: () => rejectUnsupported("expo-iap.finishTransactionAsync()"),
  getPurchaseHistoryAsync: () => {
    warnUnsupported("expo-iap.getPurchaseHistoryAsync() (no store)");
    return Promise.resolve([]);
  },
  connectAsync: () => rejectUnsupported("expo-iap.connectAsync()"),
  disconnectAsync: () => Promise.resolve(),
};
