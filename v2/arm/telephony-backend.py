#!/usr/bin/env python3
"""SevynOS ARM A4 — ModemManager/QMI telephony backend.

Wraps `mmcli --output-json` (ModemManager over QMI on the OnePlus 6T
SDM845 modem). Verbs: status, send, call, answer, hangup, messages.
Honest failure: no mmcli / no modem -> {"ok": false, "code":
"no-modem"} exit 3. Nothing fakes a sent text or connected call.
VoLTE call AUDIO is unproven until 6T hardware — labeled in status.
"""
import argparse, json, shutil, subprocess, sys

def run_mmcli(args, runner=subprocess.run):
    exe = shutil.which("mmcli")
    if not exe:
        return None, "no-modem"
    try:
        r = runner([exe, "--output-json"] + args, capture_output=True, text=True, timeout=30)
    except Exception as e:
        return None, str(e)
    if r.returncode != 0:
        return None, (r.stderr or r.stdout or "mmcli failed").strip()[:300]
    try:
        return json.loads(r.stdout), None
    except Exception:
        return None, "mmcli output unparsable"

def first_modem(runner=subprocess.run):
    data, err = run_mmcli(["-L"], runner)
    if err:
        return None, err
    modems = (data or {}).get("modem-list") or []
    if not modems:
        return None, "no-modem"
    return modems[0], None

def status(runner=subprocess.run):
    modem, err = first_modem(runner)
    if err:
        return {"ok": False, "code": "no-modem", "hasModem": False,
                "volteAudio": "unproven", "error": err}
    data, err = run_mmcli(["-m", modem], runner)
    if err:
        return {"ok": False, "code": "modem-error", "hasModem": True, "error": err}
    m = (data or {}).get("modem", {})
    gen = m.get("generic", {}); g3 = m.get("3gpp", {})
    return {"ok": True, "hasModem": True, "modem": modem,
            "state": gen.get("state"), "signal": gen.get("signal-quality", {}).get("value"),
            "operator": g3.get("operator-name"), "sim": bool(gen.get("sim")),
            "volteAudio": "unproven"}

def verb(name, to=None, body=None, runner=subprocess.run):
    modem, err = first_modem(runner)
    if err:
        return {"ok": False, "code": "no-modem", "error": err}
    cmds = {
        "send": ["-m", modem, "--messaging-create-sms=text=" + (body or "") + ",number=" + (to or "")],
        "call": ["-m", modem, "--voice-create-call=number=" + (to or "")],
        "messages": ["-m", modem, "--messaging-list-sms"],
    }
    if name in ("answer", "hangup"):
        return {"ok": False, "code": "no-active-call",
                "error": "answer/hangup need an active call path from mmcli --voice-list-calls; none tracked yet"}
    data, err = run_mmcli(cmds[name], runner)
    if err:
        return {"ok": False, "code": "modem-error", "error": err}
    return {"ok": True, "verb": name, "result": data, "volteAudio": "unproven"}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("verb", choices=["status", "send", "call", "answer", "hangup", "messages"])
    ap.add_argument("--to"); ap.add_argument("--body")
    a = ap.parse_args()
    out = status() if a.verb == "status" else verb(a.verb, a.to, a.body)
    print(json.dumps(out))
    return 0 if out.get("ok") else 3

if __name__ == "__main__":
    sys.exit(main())
