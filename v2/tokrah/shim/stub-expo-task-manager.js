// SevynOS expo-task-manager: real registry; tasks run on schedule while app process lives, registrations persist per-app.
"use strict";
const reg = globalThis.__sevynTasks || (globalThis.__sevynTasks = { defs:new Map(), regs:new Map(), timers:new Map() });
function persist() { try { const S=typeof Sevyn!=="undefined"?Sevyn:null; if(S&&S.appFileWrite) S.appFileWrite("expo-tasks.json", JSON.stringify([...reg.regs.values()])); } catch {} }
function load() { try { const S=typeof Sevyn!=="undefined"?Sevyn:null; if(S&&S.appFileRead){ const raw=S.appFileRead("expo-tasks.json"); if(raw) for(const r of JSON.parse(raw)) reg.regs.set(r.taskName,r); } } catch {} }
load();
function schedule(name) { clearInterval(reg.timers.get(name)); const r=reg.regs.get(name); if(!r) return; const mins=Math.max(1,(r.options&&r.options.minimumInterval)||15); const t=setInterval(()=>{ const fn=reg.defs.get(name); if(fn) Promise.resolve().then(()=>fn({data:r.options&&r.options.data,error:null})).catch(e=>{const S=typeof Sevyn!=="undefined"?Sevyn:null; if(S&&S.log)S.log("[task-manager] "+name+" failed: "+e);}); }, mins*60000); if(t.unref)t.unref(); reg.timers.set(name,t); }
module.exports = {
  defineTask: (name, fn) => { reg.defs.set(String(name), fn); if(reg.regs.has(String(name))) schedule(String(name)); },
  getRegisteredTasksAsync: async () => [...reg.regs.values()].map(r=>({taskName:r.taskName,taskType:r.taskType||"background",options:r.options||{}})),
  isTaskRegisteredAsync: async (name) => reg.regs.has(String(name)),
  unregisterTaskAsync: async (name) => { reg.regs.delete(String(name)); clearInterval(reg.timers.get(String(name))); persist(); },
  unregisterAllTasksAsync: async () => { reg.regs.clear(); for(const t of reg.timers.values())clearInterval(t); persist(); },
  _register: (name, options, taskType) => { reg.regs.set(String(name),{taskName:String(name),options:options||{},taskType:taskType||"background"}); persist(); schedule(String(name)); },
};
