#!/usr/bin/env python3
import json,os,subprocess,sys,tempfile
from pathlib import Path
HERE=Path(__file__).resolve().parent
fails=[]
def check(n,c,d=""):
 print(("  ok: " if c else "FAIL: ")+n+" "+d)
 if not c:fails.append(n)
with tempfile.TemporaryDirectory() as td:
 binp=Path(td)/"sevyn"
 r=subprocess.run(["gcc","-O1","-o",str(binp),str(HERE/"sevyn.c"),"-lssl","-lcrypto","-lz","-lm"],capture_output=True,text=True)
 check("builds",r.returncode==0,r.stderr[-500:])
 env={**os.environ,"SEVYN_SHELL_COMPONENTS_PATH":str(Path(td)/"shell/components.json")}
 def run(*a): return subprocess.run([str(binp),*a],capture_output=True,text=True,env=env)
 r=run("shell","component","list");check("list stock","dock=stock" in r.stdout and "lock" not in r.stdout,r.stdout)
 r=run("shell","component","enable","dock","my-dock");check("enable",r.returncode==0,r.stderr)
 r=run("shell","component","list");check("enabled listed","dock=my-dock" in r.stdout,r.stdout)
 r=run("shell","component","enable","lock","evil");check("lock rejected",r.returncode!=0)
 r=run("shell","component","disable","dock");check("disable",r.returncode==0)
 r=run("shell","component","enable","top-bar","my-bar");run("shell","reset")
 r=run("shell","component","list");check("reset stock","top-bar=stock" in r.stdout,r.stdout)
 d=Path(td)/"my-dock";r=run("shell","component","create",str(d),"--slot","dock")
 check("create",r.returncode==0,r.stdout+r.stderr)
 m=json.loads((d/"manifest.json").read_text());check("manifest kind/slot",m.get("kind")=="shell-component" and m.get("slot")=="dock",str(m))
print("FAILURES",fails) if fails else print("all shell-component checks pass")
sys.exit(1 if fails else 0)
