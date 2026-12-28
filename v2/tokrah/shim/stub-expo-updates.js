// SevynOS — expo-updates honest disabled stub (Tokrah build46 black
// window, 2026-12-28). Byte-identical copy in v2/app-build/stubs/
// (user apps import the same implementation Tokrah does).
//
// The real package throws at module scope on SevynOS:
// requireNativeModule('ExpoUpdates') has no native module to find.
// Tokrah's components/ErrorBoundary.tsx imports it (reloadAsync
// only) and _layout renders ErrorBoundary first, so the unmapped
// import was a fatal black window behind the queueMicrotask
// recursion. SevynOS updates ship through the Store / OS nightly,
// never EAS Update, so the truthful state is: disabled, embedded
// launch, no channel/manifest/update id. Work APIs reject with
// ERR_SEVYNOS_UNSUPPORTED — never fake success (S1 rule); query
// state and listener registration stay truthful and crash-free so
// mount cannot die on them.
"use strict";
const { rejectUnsupported, warnUnsupported } = require("./unsupported.js");

const listeners = new Set();
function addListener(listener) {
  if (typeof listener === "function") listeners.add(listener);
  let removed = false;
  return {
    remove() {
      if (removed) return;
      removed = true;
      listeners.delete(listener);
    },
  };
}

const latestContext = {
  isStartupProcedureRunning: false,
  isUpdateAvailable: false,
  isUpdatePending: false,
  isChecking: false,
  isDownloading: false,
  isRestarting: false,
  restartCount: 0,
  sequenceNumber: 0,
  downloadProgress: 0,
};

function useUpdates() {
  return {
    currentlyRunning: {
      updateId: undefined,
      channel: undefined,
      createdAt: undefined,
      isEmbeddedLaunch: true,
      isEmergencyLaunch: false,
      emergencyLaunchReason: null,
      launchDuration: undefined,
      manifest: {},
      runtimeVersion: undefined,
    },
    isStartupProcedureRunning: false,
    availableUpdate: undefined,
    downloadedUpdate: undefined,
    isUpdateAvailable: false,
    isUpdatePending: false,
    isChecking: false,
    isDownloading: false,
    isRestarting: false,
    checkError: undefined,
    downloadError: undefined,
    lastCheckForUpdateTime: undefined,
    downloadProgress: 0,
  };
}

module.exports = {
  isEnabled: false,
  updateId: null,
  channel: null,
  runtimeVersion: null,
  checkAutomatically: "NEVER",
  localAssets: {},
  isEmergencyLaunch: false,
  emergencyLaunchReason: null,
  launchDuration: null,
  isEmbeddedLaunch: true,
  isUsingEmbeddedAssets: true,
  manifest: {},
  createdAt: null,
  reloadAsync: () => rejectUnsupported("expo-updates.reloadAsync()"),
  checkForUpdateAsync: () =>
    rejectUnsupported("expo-updates.checkForUpdateAsync()"),
  fetchUpdateAsync: () => rejectUnsupported("expo-updates.fetchUpdateAsync()"),
  getExtraParamsAsync: () =>
    rejectUnsupported("expo-updates.getExtraParamsAsync()"),
  setExtraParamAsync: () =>
    rejectUnsupported("expo-updates.setExtraParamAsync()"),
  readLogEntriesAsync: () =>
    rejectUnsupported("expo-updates.readLogEntriesAsync()"),
  clearLogEntriesAsync: () =>
    rejectUnsupported("expo-updates.clearLogEntriesAsync()"),
  showReloadScreen: () => rejectUnsupported("expo-updates.showReloadScreen()"),
  hideReloadScreen: () => rejectUnsupported("expo-updates.hideReloadScreen()"),
  setUpdateURLAndRequestHeadersOverride: () =>
    warnUnsupported("expo-updates.setUpdateURLAndRequestHeadersOverride()"),
  setUpdateRequestHeadersOverride: () =>
    warnUnsupported("expo-updates.setUpdateRequestHeadersOverride()"),
  addListener,
  addUpdatesStateChangeListener: addListener,
  useUpdates,
  latestContext,
  emitTestStateChangeEvent: () =>
    warnUnsupported("expo-updates.emitTestStateChangeEvent()"),
  resetLatestContext: () => {},
  UpdateCheckResultNotAvailableReason: {
    NO_UPDATE_AVAILABLE_ON_SERVER: "noUpdateAvailableOnServer",
    UPDATE_REJECTED_BY_SELECTION_POLICY: "updateRejectedBySelectionPolicy",
    UPDATE_PREVIOUSLY_FAILED: "updatePreviouslyFailed",
    ROLLBACK_REJECTED_BY_SELECTION_POLICY: "rollbackRejectedBySelectionPolicy",
  },
  UpdatesLogEntryCode: {
    NONE: "None",
    NO_UPDATES_AVAILABLE: "NoUpdatesAvailable",
    UPDATE_ASSETS_NOT_AVAILABLE: "UpdateAssetsNotAvailable",
    UPDATE_SERVER_UNREACHABLE: "UpdateServerUnreachable",
    UPDATE_HAS_INVALID_SIGNATURE: "UpdateHasInvalidSignature",
    UPDATE_CODE_SIGNING_ERROR: "UpdateCodeSigningError",
    UPDATE_FAILED_TO_LOAD: "UpdateFailedToLoad",
    ASSETS_FAILED_TO_LOAD: "AssetsFailedToLoad",
    JS_RUNTIME_ERROR: "JSRuntimeError",
    INITIALIZATION_ERROR: "InitializationError",
    UNKNOWN: "Unknown",
  },
  UpdatesLogEntryLevel: {
    TRACE: "trace",
    DEBUG: "debug",
    INFO: "info",
    WARN: "warn",
    ERROR: "error",
    FATAL: "fatal",
  },
  UpdatesCheckAutomaticallyValue: {
    ON_LOAD: "ON_LOAD",
    ON_ERROR_RECOVERY: "ON_ERROR_RECOVERY",
    WIFI_ONLY: "WIFI_ONLY",
    NEVER: "NEVER",
  },
  UpdateInfoType: { NEW: "new", ROLLBACK: "rollback" },
};
Object.defineProperty(module.exports, "__esModule", { value: true });
