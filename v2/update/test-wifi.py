#!/usr/bin/env python3
"""Host-side tests for the `sevyn net wifi connect` failure reporting.

Jamaica, 2026-12-13: even a deliberately WRONG password produced the
same "association timed out" as the right one — the connect wait
polled only wpa_state, so a handshake killed for a bad MIC and a
handshake that never started (association done, EAPOL-Key Message 1
never arriving) were indistinguishable. The fix reads the
supplicant log delta during the wait and names the stage reached.

This drives the real CLI against a MOCK wpa_cli (SEVYN_WPA_CLI) and
a fake sysfs net tree (SEVYN_SYS_CLASS_NET with a wlan0 entry; the
ioctl up-check on the nonexistent interface returns error, which
the CLI treats as "not off"). The mock answers ping/scan/
scan_results/list_networks/add_network/set_network/enable/save/
select, reports a scripted wpa_state, and appends scripted event
lines to the fake supplicant log (SEVYN_WIFI_LOG) on select_network
— the same lines init's -dd logging writes on the GF65.

Scenarios:
  wrong-password  M1 arrives, AP deauths reason=15 -> fail fast,
                  "authentication failed ... wrong password"
  jamaica         associated/4WAY, M1 never arrives -> timeout
                  naming Message 1, "password was never tested";
                  failure must disconnect (quiesce) so the failed
                  network is not retried into the next connect
  auth-reject     CTRL-EVENT-AUTH-REJECT status 13 -> refused
                  authentication, password not tested
  xfinity-after-jamaica
                  supplicant stuck retrying Jamaica (4WAY, scan
                  FAIL-BUSY), saved open xfinitywifi entry holding
                  a stale PSK -> connect must disconnect first,
                  then connect open (key_mgmt NONE, bssid any)
                  and succeed

Run: python3 v2/update/test-wifi.py
Exit 0 = all checks pass.
"""
import os
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SEVYN_C = HERE / "sevyn.c"

FAILURES = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok: {name}")
    else:
        print(f"FAIL: {name} {detail}")
        FAILURES.append(name)


MOCK_WPA_CLI = r"""#!/usr/bin/env python3
import os, sys

# argv: wpa_cli -p <ctrl> -i <iface> <cmd> [args...]
args = sys.argv[1:]
cmd = args[4] if len(args) > 4 else ""
scenario = os.environ.get("MOCK_WIFI_SCENARIO", "")
log_path = os.environ["SEVYN_WIFI_LOG"]
state_path = os.environ.get("MOCK_WIFI_STATE_FILE", "")
calls_path = os.environ.get("MOCK_WIFI_CALLS", "")

def get_state():
    try:
        return open(state_path).read().strip()
    except Exception:
        return ""

def set_state(v):
    if state_path:
        open(state_path, "w").write(v)

if calls_path:
    with open(calls_path, "a") as f:
        f.write(" ".join(args[4:]) + "\n")

if cmd == "disconnect":
    set_state("disconnected")
    print("OK")
    sys.exit(0)

if cmd == "ping":
    print("PONG")
elif cmd == "scan":
    # A supplicant stuck retrying a failed network refuses scans.
    print("FAIL-BUSY" if get_state() == "jamaica-retry" else "OK")
elif cmd == "scan_results":
    print("bssid / frequency / signal level / flags / ssid")
    print("fa:d0:0e:02:cc:f5\t2462\t-55\t[WPA2-PSK-CCMP][WPA3-SAE-CCMP][ESS]\tJamaica")
    print("aa:bb:cc:dd:ee:01\t5180\t-60\t[ESS]\txfinitywifi")
elif cmd == "list_networks":
    print("network id / ssid / bssid / flags")
    if scenario == "xfinity-after-jamaica":
        print("0\tJamaica\tany\t[CURRENT]")
        print("3\txfinitywifi\tany\t")
elif cmd == "add_network":
    print("0")
elif cmd == "get_network":
    # The saved open entry holds a stale PSK (the trap).
    if scenario == "xfinity-after-jamaica":
        print('"stale-password"')
    else:
        print("FAIL")
elif cmd == "select_network":
    lines = {
        "wrong-password": [
            "wlan0: WPA: RX message 1 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: CTRL-EVENT-DISCONNECTED bssid=fa:d0:0e:02:cc:f5 reason=15",
        ],
        "jamaica": [
            "wlan0: CTRL-EVENT-SUBNET-STATUS-UPDATE status=0",
        ],
        "auth-reject": [
            "wlan0: CTRL-EVENT-AUTH-REJECT bssid=fa:d0:0e:02:cc:f5 auth_type=0 auth_transaction=2 status_code=13",
        ],
    }.get(scenario, [])
    with open(log_path, "a") as f:
        for line in lines:
            f.write(line + "\n")
    set_state("selected")
    print("OK")
elif cmd == "status":
    st = get_state()
    if scenario == "xfinity-after-jamaica":
        if st == "jamaica-retry":
            print("wpa_state=4WAY_HANDSHAKE")
            print("ssid=Jamaica")
        elif st == "selected":
            print("wpa_state=COMPLETED")
            print("ssid=xfinitywifi")
        else:
            print("wpa_state=DISCONNECTED")
        print("bssid=aa:bb:cc:dd:ee:01")
    elif st == "selected":
        state = {
            "wrong-password": "4WAY_HANDSHAKE",
            "jamaica": "4WAY_HANDSHAKE",
            "auth-reject": "AUTHENTICATING",
        }.get(scenario, "DISCONNECTED")
        print(f"wpa_state={state}")
        print("ssid=Jamaica")
        print("bssid=fa:d0:0e:02:cc:f5")
    else:
        print("wpa_state=DISCONNECTED")
else:
    print("OK")
"""


def main():
    tmp = tempfile.mkdtemp(prefix="sevyn-wifi-test-")
    binary = os.path.join(tmp, "sevyn")
    subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", binary, str(SEVYN_C),
         "-lssl", "-lcrypto", "-lz"],
        check=True,
    )
    mock = os.path.join(tmp, "wpa_cli")
    Path(mock).write_text(MOCK_WPA_CLI)
    os.chmod(mock, 0o755)
    net_tree = os.path.join(tmp, "net")
    os.makedirs(os.path.join(net_tree, "wlan0"))
    conf = os.path.join(tmp, "wifi", "wpa_supplicant.conf")
    log = os.path.join(tmp, "wifi", "wpa_supplicant.log")
    os.makedirs(os.path.dirname(conf), exist_ok=True)

    calls = os.path.join(tmp, "calls.txt")
    state_file = os.path.join(tmp, "mock-state.txt")

    def connect(scenario, ssid="Jamaica", psk="test-password-123"):
        # Fresh log per attempt, seeded with a stale line from a
        # PREVIOUS attempt: its disconnect reason must not leak
        # into this attempt's verdict (the CLI snapshots the log
        # offset before select_network).
        Path(log).write_text(
            "wlan0: CTRL-EVENT-DISCONNECTED bssid=aa:bb:cc:dd:ee:ff reason=15\n"
        )
        Path(calls).write_text("")
        Path(state_file).write_text(
            "jamaica-retry" if scenario == "xfinity-after-jamaica" else ""
        )
        env = dict(os.environ)
        env.update({
            "SEVYN_WPA_CLI": mock,
            "SEVYN_SYS_CLASS_NET": net_tree,
            "SEVYN_WIFI_CONF": conf,
            "SEVYN_WIFI_CTRL_DIR": os.path.join(tmp, "ctrl"),
            "SEVYN_WIFI_LOG": log,
            "SEVYN_WIFI_CONNECT_WAIT_S": "3",
            "MOCK_WIFI_SCENARIO": scenario,
            "MOCK_WIFI_CALLS": calls,
            "MOCK_WIFI_STATE_FILE": state_file,
        })
        argv = [binary, "net", "wifi", "connect", ssid]
        if psk:
            argv.append(psk)
        r = subprocess.run(
            argv, env=env, capture_output=True, text=True, timeout=60,
        )
        return r.returncode, r.stdout + r.stderr

    def read_calls():
        return Path(calls).read_text().splitlines()

    rc, out = connect("wrong-password")
    check("wrong password fails", rc != 0, out)
    check("wrong password named as authentication failure",
          "authentication failed" in out and "wrong password" in out, out)
    check("wrong password is not a generic timeout",
          "association timed out" not in out, out)

    rc, out = connect("jamaica")
    check("jamaica (no M1) fails", rc != 0, out)
    check("jamaica names missing Message 1",
          "never sent EAPOL-Key message 1" in out, out)
    check("jamaica says password was never tested",
          "password was never tested" in out, out)
    check("stale log line does not leak into verdict",
          "authentication failed" not in out, out)

    check("jamaica failure disconnects (quiesces retry loop)",
          "disconnect" in read_calls(), str(read_calls()))

    rc, out = connect("xfinity-after-jamaica", ssid="xfinitywifi", psk=None)
    xcalls = read_calls()
    check("xfinity after jamaica connects", rc == 0, out)
    check("xfinity reported connected", "connected: xfinitywifi" in out, out)
    check("stuck attempt disconnected before scan",
          "disconnect" in xcalls and "scan" in xcalls
          and xcalls.index("disconnect") < xcalls.index("scan"),
          str(xcalls))
    check("open network uses key_mgmt NONE despite stale PSK",
          any("key_mgmt NONE" in c for c in xcalls)
          and not any("WPA-PSK" in c for c in xcalls), str(xcalls))
    check("pinned BSSID cleared", any("bssid any" in c for c in xcalls),
          str(xcalls))

    rc, out = connect("auth-reject")
    check("auth-reject fails", rc != 0, out)
    check("auth-reject named with status code",
          "refused authentication (status 13)" in out, out)

    if FAILURES:
        print(f"\n{len(FAILURES)} FAILURES")
        return 1
    print("\nall wifi connect-reporting checks pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
