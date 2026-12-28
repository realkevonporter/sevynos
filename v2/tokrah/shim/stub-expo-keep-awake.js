// SevynOS expo-keep-awake: refcounted host idle-inhibit when present, loud otherwise.
"use strict";
const React = require("react");
const { rejectUnsupported } = require("./unsupported.js");
const tags = new Set();
function host() { const S = typeof Sevyn !== "undefined" ? Sevyn : null; return S && typeof S.keepAwake === "function" ? S : null; }
async function activate(tag) { const t = String(tag || "default"); const S = host(); if (!S) return rejectUnsupported("expo-keep-awake.activateKeepAwakeAsync() — no host idle-inhibit verb"); if (S.keepAwake(true) === false) return rejectUnsupported("expo-keep-awake — host refused idle inhibit"); tags.add(t); }
async function deactivate(tag) { const t = String(tag || "default"); tags.delete(t); const S = host(); if (S && tags.size === 0) S.keepAwake(false); }
function useKeepAwake(tag) { React.useEffect(() => { activate(tag).catch(()=>{}); return () => { deactivate(tag); }; }, [tag]); }
module.exports = { isAvailableAsync: async () => !!host(), activateKeepAwakeAsync: activate, deactivateKeepAwake: deactivate, deactivateKeepAwakeAsync: deactivate, useKeepAwake, default: useKeepAwake };
Object.defineProperty(module.exports, "__esModule", { value: true });
