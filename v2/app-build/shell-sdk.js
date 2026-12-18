// @sevynos/shell — SDK for installable RN shell components.
// Ordinary RN component; data via host status + gated CLI (cli.exec).
import * as React from "react";
function cli(cmd){ try{ const r=Sevyn.exec(cmd); const i=r.indexOf("\n"); return i<0?"":r.slice(i+1);}catch(e){return "";} }
export const SHELL_SLOTS=["dock","top-bar","launcher","control-center","notification-center","desktop-widget"];
export function useStatus(){ const [s,setS]=React.useState(()=>{try{return Sevyn.getStatus()||{}}catch(e){return{}}});
 React.useEffect(()=>{ try{Sevyn.onStatus(ev=>setS(ev||{}));}catch(e){} },[]); return s; }
export function useApps(){ const [a,setA]=React.useState([]);
 React.useEffect(()=>{ const out=cli("app list --raw"); setA(out.split("\n").filter(Boolean).map(l=>{const f=l.split("|");return{id:f[0],name:f[1],version:f[2]};})); },[]); return a; }
export function useWindows(){ return useApps().filter(a=>a.id); }
export function launchApp(id){ return cli("app launch "+id); }
export function openControlCenter(){ return cli("shell component open control-center"); }
export const theme={accent:"#5B5BD6",surface:"rgba(30,30,34,0.82)",text:"#ffffff",muted:"#a1a1aa",radius:18};
export default {SHELL_SLOTS,useStatus,useApps,useWindows,launchApp,openControlCenter,theme};
