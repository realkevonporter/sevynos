// SevynOS expo-status-bar: forwards to real RN StatusBar / shell status channel.
"use strict";
const React = require("react");
function rn() { try { return require("react-native").StatusBar; } catch { return null; } }
function apply(props) { const SB = rn(); if (!SB) return; const p = props || {};
  if (p.style && SB.setBarStyle) SB.setBarStyle(p.style === "light" ? "light-content" : p.style === "dark" ? "dark-content" : "default", !!p.animated);
  if (SB.setHidden) SB.setHidden(!!p.hidden, p.hideTransitionAnimation || "fade");
  if (p.backgroundColor && SB.setBackgroundColor) SB.setBackgroundColor(p.backgroundColor, !!p.animated);
  if (SB.setTranslucent) SB.setTranslucent(!!p.translucent);
  if (SB.setNetworkActivityIndicatorVisible) SB.setNetworkActivityIndicatorVisible(!!p.networkActivityIndicatorVisible);
}
function StatusBar(props) { React.useEffect(() => { apply(props); }); return null; }
module.exports = { StatusBar, default: StatusBar, setStatusBarStyle: (s,a)=>apply({style:s,animated:a}), setStatusBarHidden:(h,a)=>apply({hidden:h,hideTransitionAnimation:a}), setStatusBarBackgroundColor:(c,a)=>apply({backgroundColor:c,animated:a}), setStatusBarTranslucent:(t)=>apply({translucent:t}), setStatusBarNetworkActivityIndicatorVisible:(v)=>apply({networkActivityIndicatorVisible:v}) };
Object.defineProperty(module.exports, "__esModule", { value: true });
