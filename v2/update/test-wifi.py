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
  m3-stall-retry  transitional, M3 arrives then IGTK install
                  fails -> retry ONCE plain WPA-PSK/PMF-off with
                  group_mgmt reset to the 128-bit pair and
                  CCMP-only pairwise/group, connects (password
                  was accepted at M3)
  m3-stall-retry-fails
                  same, but the plain retry also stalls at M3
                  -> final error line after the retry note
  group-mgmt cap  group_mgmt is capped to the BIP ciphers the
                  driver claims via `iw phy info`; no iw answer
                  falls back to AES-128-CMAC BIP-GMAC-128, a
                  driver claiming the 256-bit variants keeps
                  them (pure WPA3 stays joinable)
  m3-stall-wpa3   pure WPA3, M3 + IGTK failure -> named IGTK
                  error, NO plain-PSK downgrade retry
  transitional    Jamaica scan is WPA2-PSK+WPA3-SAE -> profile
                  must offer WPA-PSK SAE, ieee80211w=1, and
                  sae_password alongside psk (2026-12-13: M1
                  arrives, PMF-off PSK-only profile refused)
  wpa2            positively-WPA2 scan -> plain WPA-PSK,
                  ieee80211w=0, no sae_password
  dhcp-retry      udhcpc no-lease once, lease on retry -> connects
  dhcp-no-lease   udhcpc never leases -> honest failure, never
                  "connected / address: none" success
  xfinity-after-jamaica
                  supplicant stuck retrying Jamaica (4WAY, scan
                  FAIL-BUSY), saved open xfinitywifi entry holding
                  a stale PSK -> connect must disconnect first,
                  then connect open (key_mgmt NONE, bssid any)
                  and succeed
  stored-psk-no-sae
                  transitional AP, saved entry holds a PSK but no
                  sae_password, reconnect without a password ->
                  SAE is not offered (W4), plain WPA-PSK/PMF-off
  stored-psk-sae  same but sae_password is stamped -> SAE offered
  wired-validate  `net wired renew` refuses wlan0 (wireless), lo
                  (loopback) and a non-ethernet sysfs type (E5)
  dhcp-lock       a held per-interface flock blocks a wired
                  renew with an honest error and no udhcpc run;
                  released, the renew succeeds (E1)
  resume-wired    `net resume` renews wired DHCP even when wifi
                  already renewed successfully (E2)
  m4-disconnect   M4 sent then disconnect reason=7 / SCANNING
                  -> fail fast, ladder plain then PMF-on PSK,
                  connects on PMF-on; all-rungs-fail variant
                  names disconnect reason 7, password accepted
  ptk-fail        M3 verified, M4 sent, PTK install refused,
                  locally_generated reason=1 + WRONG_KEY label
                  (Jamaica 2026-12-16 photo) -> ladder rung 2
                  connects; all-rungs variant names PTK install,
                  password accepted, never wrong-password
  stored-psk-m3   stored PSK, no sae_password, M3 stall ->
                  ladder plain -> PMF-on PSK connects
  wedged-status   status poll wedges on rung 1 (Jamaica ladder
                  hang 2026-12-16: unbounded wpa_cli ate the
                  host deadline) -> per-call timeout fails the
                  rung, ladder connects on rung 2
  wedged-apply    rung 2 profile-apply set_network wedges ->
                  timeout skips to rung 3, connects
  hidden-scan     hidden SSID row (literal \x00 escapes) ->
                  scan lists "Hidden network", never raw escapes
  auto-dhcp       boot auto-connect: COMPLETED with no address
                  -> watcher pass DHCPs; DISCONNECTED and a held
                  connect lock never DHCP; forked watcher is a
                  singleton (Jamaica 2026-12-17: connected (none)
                  until manual reconnect)
  enterprise      WPA2-EAP / FT-EAP scan rows classify
                  enterprise+secured; PEAP connect writes
                  key_mgmt WPA-EAP, eap/identity/password/
                  phase1/phase2 (+domain fields, unverified-CA
                  note); TTLS writes phase2 auth=PAP; missing
                  username/password refuses before any entry
                  is created; stored enterprise reconnects
                  with no arguments; a class change recreates
                  the entry; EAP failure is named as enterprise
                  authentication failure, never wrong-PSK
  captive         generate_204 probe against a local HTTP
                  server: 302 -> captive yes + resolved portal
                  on connect, 204 -> captive no, 200 -> captive
                  yes; the captive verb + status cache lines;
                  RFC 8908 capport JSON wins over generate_204
  scan            automatic scanning's CLI gate: a plain scan
                  lists networks; FAIL-BUSY fails honestly with
                  no stale scan_results read; a connect in
                  progress (AUTHENTICATING / ASSOCIATING /
                  4WAY / GROUP) defers the scan without issuing
                  one; a held scan flock (another surface's scan)
                  fails fast, released it scans again

Run: python3 v2/update/test-wifi.py
Exit 0 = all checks pass.
"""
import fcntl
import http.server
import os
import threading
import signal
import time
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
import os, sys, time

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
    print("FAIL-BUSY" if get_state() == "jamaica-retry"
          or scenario == "scan-busy" else "OK")
elif cmd == "scan_results":
    print("bssid / frequency / signal level / flags / ssid")
    if scenario == "wpa2":
        print("fa:d0:0e:02:cc:f5\t2462\t-55\t[WPA2-PSK-CCMP][ESS]\tJamaica")
    elif scenario == "m3-stall-wpa3":
        print("fa:d0:0e:02:cc:f5\t2462\t-55\t[WPA3-SAE-CCMP][ESS]\tJamaica")
    else:
        print("fa:d0:0e:02:cc:f5\t2462\t-55\t[WPA2-PSK-CCMP][WPA3-SAE-CCMP][ESS]\tJamaica")
    if scenario.startswith("enterprise") or scenario in (
            "eap-failure", "stored-enterprise"):
        print("aa:bb:cc:dd:ee:03\t5180\t-50\t[WPA2-EAP-CCMP][ESS]\tCorpNet")
        print("aa:bb:cc:dd:ee:04\t2462\t-65\t[FT-EAP-CCMP][ESS]\tCampus")
    print("aa:bb:cc:dd:ee:01\t5180\t-60\t[ESS]\txfinitywifi")
    if scenario == "hidden-scan":
        print("aa:bb:cc:dd:ee:02\t2462\t-70\t[WPA2-PSK-CCMP][ESS]\t"
              + "\\x00" * 8)
elif cmd == "set_network" and scenario == "wedged-apply" \
        and "key_mgmt" in args:
    # Initial key_mgmt set is call 1; rung 2's profile-apply
    # key_mgmt set (call 2) wedges; rung 3's (call 3) answers.
    try:
        n = sum("set_network" in l and "key_mgmt" in l
                for l in open(calls_path).read().splitlines())
    except Exception:
        n = 1
    if n == 2:
        time.sleep(30)
    print("OK")
elif cmd == "list_networks":
    print("network id / ssid / bssid / flags")
    if scenario == "xfinity-after-jamaica":
        print("0\tJamaica\tany\t[CURRENT]")
        print("3\txfinitywifi\tany\t")
    elif scenario in ("stored-psk-no-sae", "stored-psk-sae",
                      "stored-psk-m3"):
        print("0\tJamaica\tany\t")
    elif scenario in ("stored-enterprise", "enterprise-recreate"):
        print("0\tCorpNet\tany\t")
elif cmd == "add_network":
    print("0")
elif cmd == "get_network":
    field = args[6] if len(args) > 6 else ""
    # The saved open entry holds a stale PSK (the trap).
    if scenario == "xfinity-after-jamaica" and field == "psk":
        print('"stale-password"')
    elif scenario in ("stored-psk-no-sae", "stored-psk-m3") and field == "psk":
        print('"stored-password"')
    elif scenario == "stored-psk-sae" and field in ("psk",
                                                     "sae_password"):
        print('"stored-password"')
    elif scenario == "stored-enterprise" and field == "identity":
        print('"alice@example.com"')
    elif scenario == "stored-enterprise" and field == "password":
        print('"stored-secret"')
    elif scenario == "stored-enterprise" and field == "key_mgmt":
        print("WPA-EAP")
    elif scenario == "stored-enterprise" and field == "eap":
        print("PEAP")
    elif scenario == "enterprise-recreate" and field == "key_mgmt":
        print("WPA-PSK")
    elif scenario == "enterprise-recreate" and field == "psk":
        print('"old-password"')
    else:
        print("FAIL")
elif cmd == "select_network":
    # Count selects from the calls log: disconnect (between the
    # M3-stall passes) overwrites the state file.
    try:
        nsel = sum("select_network" in l
                   for l in open(calls_path).read().splitlines())
    except Exception:
        nsel = 1
    lines = {
        "m3-stall-retry": [
            "wlan0: WPA: RX message 1 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: RX message 3 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: Failed to configure IGTK to the driver",
            "wlan0: CTRL-EVENT-DISCONNECTED bssid=fa:d0:0e:02:cc:f5 reason=1",
        ] if nsel == 1 else [],
        "m3-stall-retry-fails": [
            "wlan0: WPA: RX message 1 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: RX message 3 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: Failed to configure IGTK to the driver",
            "wlan0: CTRL-EVENT-DISCONNECTED bssid=fa:d0:0e:02:cc:f5 reason=1",
        ],
        "m3-stall-wpa3": [
            "wlan0: WPA: RX message 1 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: RX message 3 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: Sending EAPOL-Key 4/4",
            "wlan0: WPA: Failed to configure IGTK to the driver",
        ],
        "m4-ladder": [
            "wlan0: WPA: RX message 1 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: RX message 3 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: Sending EAPOL-Key 4/4",
            "wlan0: CTRL-EVENT-DISCONNECTED bssid=fa:d0:0e:02:cc:f5 reason=7",
        ] if nsel < 3 else [],
        "m4-fails": [
            "wlan0: WPA: RX message 1 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: RX message 3 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: Sending EAPOL-Key 4/4",
            "wlan0: CTRL-EVENT-DISCONNECTED bssid=fa:d0:0e:02:cc:f5 reason=7",
        ],
        "ptk-ladder": [
            "wlan0: WPA: RX message 1 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: RX message 3 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: Sending EAPOL-Key 4/4",
            "wlan0: WPA: Failed to set PTK to the driver (alg=5 keylen=32 bssid=fa:d0:0e:02:cc:f5)",
            "wlan0: CTRL-EVENT-DISCONNECTED bssid=fa:d0:0e:02:cc:f5 reason=1 locally_generated=1",
            "wlan0: WPA: 4-Way Handshake failed - pre-shared key may be incorrect",
            'wlan0: CTRL-EVENT-SSID-TEMP-DISABLED id=3 ssid="Jamaica" auth_failures=3 duration=30 reason=WRONG_KEY',
        ] if nsel == 1 else [],
        "ptk-fails": [
            "wlan0: WPA: RX message 1 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: RX message 3 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: Sending EAPOL-Key 4/4",
            "wlan0: WPA: Failed to set PTK to the driver (alg=5 keylen=32 bssid=fa:d0:0e:02:cc:f5)",
            "wlan0: CTRL-EVENT-DISCONNECTED bssid=fa:d0:0e:02:cc:f5 reason=1 locally_generated=1",
            "wlan0: WPA: 4-Way Handshake failed - pre-shared key may be incorrect",
            'wlan0: CTRL-EVENT-SSID-TEMP-DISABLED id=3 ssid="Jamaica" auth_failures=3 duration=30 reason=WRONG_KEY',
        ],
        "wedged-status": [
            "wlan0: WPA: RX message 1 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: RX message 3 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: Failed to configure IGTK to the driver",
            "wlan0: CTRL-EVENT-DISCONNECTED bssid=fa:d0:0e:02:cc:f5 reason=1",
        ] if nsel == 1 else [],
        "wedged-apply": [
            "wlan0: WPA: RX message 1 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: RX message 3 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: Failed to configure IGTK to the driver",
            "wlan0: CTRL-EVENT-DISCONNECTED bssid=fa:d0:0e:02:cc:f5 reason=1",
        ] if nsel == 1 else [],
        "stored-psk-m3": [
            "wlan0: WPA: RX message 1 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: RX message 3 of 4-Way Handshake from fa:d0:0e:02:cc:f5 (ver=2)",
            "wlan0: WPA: Failed to configure IGTK to the driver",
            "wlan0: CTRL-EVENT-DISCONNECTED bssid=fa:d0:0e:02:cc:f5 reason=1",
        ] if nsel == 1 else [],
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
        "eap-failure": [
            "wlan0: CTRL-EVENT-EAP-FAILURE EAP authentication failed",
            "wlan0: CTRL-EVENT-DISCONNECTED bssid=aa:bb:cc:dd:ee:03 reason=23",
        ],
    }.get(scenario, [])
    with open(log_path, "a") as f:
        for line in lines:
            f.write(line + "\n")
    set_state(f"sel:{nsel}")
    print("OK")
elif cmd == "status":
    st = get_state()
    if scenario == "wedged-status" and st == "sel:1":
        time.sleep(30)
    if st.startswith("wpa:"):
        print(f"wpa_state={st[4:]}")
        print("ssid=Jamaica")
        print("bssid=fa:d0:0e:02:cc:f5")
    elif scenario == "resume":
        print("wpa_state=COMPLETED")
        print("ssid=Jamaica")
        print("bssid=fa:d0:0e:02:cc:f5")
    elif scenario == "captive-connected":
        print("wpa_state=COMPLETED")
        print("ssid=xfinitywifi")
        print("bssid=aa:bb:cc:dd:ee:01")
        print("ip_address=10.0.0.5")
    elif scenario == "xfinity-after-jamaica":
        if st == "jamaica-retry":
            print("wpa_state=4WAY_HANDSHAKE")
            print("ssid=Jamaica")
        elif st.startswith("sel:"):
            print("wpa_state=COMPLETED")
            print("ssid=xfinitywifi")
        else:
            print("wpa_state=DISCONNECTED")
        print("bssid=aa:bb:cc:dd:ee:01")
    elif st.startswith("sel:") and scenario in ("m4-ladder",
                                                "m4-fails"):
        # First poll 4WAY, then SCANNING (deauth straight to
        # rescan, never DISCONNECTED): count status calls
        # since the last select from the calls log.
        try:
            calls = open(calls_path).read().splitlines()
            last_sel = max(i for i, l in enumerate(calls)
                           if "select_network" in l)
            nstatus = sum(l == "status"
                          for l in calls[last_sel:])
        except Exception:
            nstatus = 1
        if scenario == "m4-ladder" and st == "sel:3":
            state = "COMPLETED"
        else:
            state = "4WAY_HANDSHAKE" if nstatus <= 1 else "SCANNING"
        print(f"wpa_state={state}")
        print("ssid=Jamaica")
        print("bssid=fa:d0:0e:02:cc:f5")
    elif st.startswith("sel:"):
        state = {
            "wrong-password": "4WAY_HANDSHAKE",
            "jamaica": "4WAY_HANDSHAKE",
            "auth-reject": "AUTHENTICATING",
            "m3-stall-wpa3": "4WAY_HANDSHAKE",
            "m3-stall-retry": "COMPLETED" if st == "sel:2" else "4WAY_HANDSHAKE",
            "m3-stall-retry-fails": "4WAY_HANDSHAKE",
            "wpa2": "COMPLETED",
            "stored-psk-no-sae": "COMPLETED",
            "stored-psk-sae": "COMPLETED",
            "stored-psk-m3": "COMPLETED" if st == "sel:2" else "4WAY_HANDSHAKE",
            "ptk-ladder": "COMPLETED" if st == "sel:2" else "4WAY_HANDSHAKE",
            "wedged-status": "COMPLETED" if st == "sel:2" else "4WAY_HANDSHAKE",
            "wedged-apply": "COMPLETED" if st == "sel:2" else "4WAY_HANDSHAKE",
            "ptk-fails": "4WAY_HANDSHAKE",
            "dhcp-retry": "COMPLETED",
            "dhcp-no-lease": "COMPLETED",
            "enterprise-peap": "COMPLETED",
            "enterprise-ttls": "COMPLETED",
            "enterprise-recreate": "COMPLETED",
            "stored-enterprise": "COMPLETED",
            "eap-failure": "AUTHENTICATING",
            "captive-302": "COMPLETED",
            "captive-204": "COMPLETED",
        }.get(scenario, "DISCONNECTED")
        print(f"wpa_state={state}")
        if scenario.startswith(("dhcp", "captive")):
            print("ssid=xfinitywifi")
        elif scenario.startswith("enterprise") or scenario in (
                "eap-failure", "stored-enterprise"):
            print("ssid=CorpNet")
        else:
            print("ssid=Jamaica")
        print("bssid=fa:d0:0e:02:cc:f5")
    else:
        print("wpa_state=DISCONNECTED")
else:
    print("OK")
"""


MOCK_IW = r"""#!/usr/bin/env python3
import os, sys
mode = os.environ.get("MOCK_IW_MODE", "fail")
if mode == "fail":
    sys.exit(1)
print("Wiphy phy0")
print("\tSupported Ciphers:")
print("\t\t* WEP40 (00-0f-ac:1)")
print("\t\t* CCMP-128 (00-0f-ac:4)")
print("\t\t* BIP-CMAC-128 (00-0f-ac:6)")
print("\t\t* GCMP-128 (00-0f-ac:8)")
print("\t\t* BIP-GMAC-128 (00-0f-ac:11)")
if mode == "256":
    print("\t\t* BIP-GMAC-256 (00-0f-ac:12)")
    print("\t\t* BIP-CMAC-256 (00-0f-ac:13)")
print("\tAvailable Antennas: TX 0 RX 0")
"""


MOCK_UDHCPC = r"""#!/usr/bin/env python3
import os, sys
mode = os.environ.get("MOCK_DHCP_MODE", "success")
calls = os.environ.get("MOCK_DHCP_CALLS", "")
n = 0
if calls:
    try:
        n = len(open(calls).read().splitlines())
    except Exception:
        n = 0
    iface = ""
    if "-i" in sys.argv:
        iface = sys.argv[sys.argv.index("-i") + 1]
    with open(calls, "a") as f:
        f.write(f"udhcpc {iface}\n")
if mode == "fail" or (mode == "retry" and n == 0):
    print("udhcpc: no lease, failing")
    sys.exit(1)
print("udhcpc: lease obtained")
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
    mock_iw = os.path.join(tmp, "iw")
    Path(mock_iw).write_text(MOCK_IW)
    os.chmod(mock_iw, 0o755)
    mock_dhcp = os.path.join(tmp, "udhcpc")
    Path(mock_dhcp).write_text(MOCK_UDHCPC)
    os.chmod(mock_dhcp, 0o755)
    dhcp_calls = os.path.join(tmp, "dhcp-calls.txt")
    net_tree = os.path.join(tmp, "net")
    os.makedirs(os.path.join(net_tree, "wlan0", "wireless"))
    os.makedirs(os.path.join(net_tree, "wlan0", "phy80211"))
    Path(net_tree, "wlan0", "phy80211", "name").write_text("phy0\n")
    Path(net_tree, "wlan0", "carrier").write_text("1\n")
    os.makedirs(os.path.join(net_tree, "eth0"))
    Path(net_tree, "eth0", "carrier").write_text("1\n")
    Path(net_tree, "eth0", "type").write_text("1\n")
    os.makedirs(os.path.join(net_tree, "lo"))
    Path(net_tree, "lo", "carrier").write_text("1\n")
    Path(net_tree, "lo", "type").write_text("772\n")
    lock_dir = os.path.join(tmp, "locks")
    os.makedirs(lock_dir)
    conf = os.path.join(tmp, "wifi", "wpa_supplicant.conf")
    log = os.path.join(tmp, "wifi", "wpa_supplicant.log")
    os.makedirs(os.path.dirname(conf), exist_ok=True)

    calls = os.path.join(tmp, "calls.txt")
    state_file = os.path.join(tmp, "mock-state.txt")

    captive_state = os.path.join(tmp, "captive.state")
    capport_file = os.path.join(tmp, "udhcpc-wlan0.capport")
    no_capport = os.path.join(tmp, "no-such-capport")

    def connect(scenario, ssid="Jamaica", psk="test-password-123",
                dhcp_mode="success", iw_mode="fail",
                extra_args=None, extra_env=None):
        # Fresh log per attempt, seeded with a stale line from a
        # PREVIOUS attempt: its disconnect reason must not leak
        # into this attempt's verdict (the CLI snapshots the log
        # offset before select_network).
        Path(log).write_text(
            "wlan0: CTRL-EVENT-DISCONNECTED bssid=aa:bb:cc:dd:ee:ff reason=15\n"
        )
        Path(calls).write_text("")
        Path(dhcp_calls).write_text("")
        Path(state_file).write_text(
            "jamaica-retry" if scenario == "xfinity-after-jamaica" else ""
        )
        # Captive cache isolation: each connect starts with no
        # cached verdict (the captive scenarios then read back
        # exactly what their connect wrote).
        Path(captive_state).unlink(missing_ok=True)
        env = dict(os.environ)
        env.update({
            "SEVYN_WPA_CLI": mock,
            "SEVYN_SYS_CLASS_NET": net_tree,
            "SEVYN_WIFI_CONF": conf,
            "SEVYN_WIFI_CTRL_DIR": os.path.join(tmp, "ctrl"),
            "SEVYN_WIFI_LOG": log,
            "SEVYN_WIFI_CONNECT_WAIT_S": "3",
            "SEVYN_WPA_CLI_TIMEOUT_MS": "300",
            "MOCK_WIFI_SCENARIO": scenario,
            "MOCK_WIFI_CALLS": calls,
            "MOCK_WIFI_STATE_FILE": state_file,
            "SEVYN_UDHCPC": mock_dhcp,
            "SEVYN_IW": mock_iw,
            "MOCK_IW_MODE": iw_mode,
            "MOCK_DHCP_MODE": dhcp_mode,
            "MOCK_DHCP_CALLS": dhcp_calls,
            "SEVYN_NET_LOCK_DIR": lock_dir,
            "SEVYN_WIRED_CARRIER_WAIT_S": "0",
            "SEVYN_WIFI_DHCP_WATCH": "0",
            # Connect now probes for a captive portal after
            # DHCP; off by default so existing scenarios never
            # touch the network. Captive scenarios override the
            # probe URL to the local test server.
            "SEVYN_CAPTIVE_PROBE": "off",
            "SEVYN_CAPTIVE_STATE": captive_state,
            "SEVYN_CAPTIVE_CAPPORT_FILE": no_capport,
        })
        if extra_env:
            env.update(extra_env)
        argv = [binary, "net", "wifi", "connect", ssid]
        if psk:
            argv.append(psk)
        if extra_args:
            argv.extend(extra_args)
        r = subprocess.run(
            argv, env=env, capture_output=True, text=True, timeout=60,
        )
        return r.returncode, r.stdout + r.stderr

    def read_calls():
        return Path(calls).read_text().splitlines()

    def run_cli(args, scenario="", extra_env=None, state=""):
        Path(calls).write_text("")
        Path(dhcp_calls).write_text("")
        Path(state_file).write_text(state)
        env = dict(os.environ)
        env.update({
            "SEVYN_WPA_CLI": mock,
            "SEVYN_SYS_CLASS_NET": net_tree,
            "SEVYN_WIFI_CONF": conf,
            "SEVYN_WIFI_CTRL_DIR": os.path.join(tmp, "ctrl"),
            "SEVYN_WIFI_LOG": log,
            "MOCK_WIFI_SCENARIO": scenario,
            "MOCK_WIFI_CALLS": calls,
            "MOCK_WIFI_STATE_FILE": state_file,
            "SEVYN_UDHCPC": mock_dhcp,
            "MOCK_DHCP_MODE": "success",
            "MOCK_DHCP_CALLS": dhcp_calls,
            "SEVYN_NET_LOCK_DIR": lock_dir,
            "SEVYN_WIRED_CARRIER_WAIT_S": "0",
            "SEVYN_WIFI_DHCP_WATCH": "0",
            "SEVYN_CAPTIVE_PROBE": "off",
            "SEVYN_CAPTIVE_STATE": captive_state,
            "SEVYN_CAPTIVE_CAPPORT_FILE": no_capport,
        })
        if extra_env:
            env.update(extra_env)
        r = subprocess.run([binary, *args], env=env,
                           capture_output=True, text=True, timeout=60)
        return r.returncode, r.stdout + r.stderr

    rc, out = connect("wrong-password")
    check("wrong password fails", rc != 0, out)
    check("wrong password named as authentication failure",
          "authentication failed" in out and "wrong password" in out, out)
    check("wrong password is not a generic timeout",
          "association timed out" not in out, out)
    check("wrong password does not retry plain PSK",
          sum("select_network" in c for c in read_calls()) == 1,
          str(read_calls()))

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

    # Transitional profile assertions ride the wrong-password
    # attempt's calls (Jamaica scan = PSK+SAE): re-run to capture.
    rc, out = connect("wrong-password")
    tcalls = read_calls()
    check("transitional offers WPA-PSK SAE",
          any("key_mgmt WPA-PSK SAE" in c for c in tcalls), str(tcalls))
    check("transitional sets ieee80211w 1 (PMF optional)",
          any("ieee80211w 1" in c for c in tcalls), str(tcalls))
    check("transitional rung 1 pairwise CCMP-only, group CCMP+TKIP",
          any(c.endswith("pairwise CCMP") for c in tcalls)
          and any(c.endswith("group CCMP TKIP") for c in tcalls)
          and not any("GCMP" in c for c in tcalls),
          str(tcalls))
    check("transitional caps group_mgmt to 128-bit BIP without iw",
          any(c.endswith("group_mgmt AES-128-CMAC BIP-GMAC-128")
              for c in tcalls)
          and not any("256" in c for c in tcalls), str(tcalls))

    # Driver claiming only 128-bit BIP: same cap, from iw.
    rc, out = connect("wrong-password", iw_mode="128")
    icalls = read_calls()
    check("iw 128-only driver caps group_mgmt to 128-bit BIP",
          any(c.endswith("group_mgmt AES-128-CMAC BIP-GMAC-128")
              for c in icalls)
          and not any("BIP-GMAC-256" in c or "BIP-CMAC-256" in c
                      for c in icalls), str(icalls))

    # Transitional rung 1 hard-caps BIP at 128-bit even when
    # the driver claims 256 (Jamaica round 2); pure WPA3
    # below keeps the 256-bit variants.
    rc, out = connect("wrong-password", iw_mode="256")
    icalls = read_calls()
    check("transitional rung 1 hard-caps BIP despite iw 256",
          any(c.endswith("group_mgmt AES-128-CMAC BIP-GMAC-128")
              for c in icalls)
          and not any("256" in c for c in icalls), str(icalls))
    check("transitional sets sae_password alongside psk",
          any('sae_password "test-password-123"' in c for c in tcalls)
          and any('psk "test-password-123"' in c for c in tcalls),
          str(tcalls))

    rc, out = connect("wpa2")
    wcalls = read_calls()
    check("wpa2 connects", rc == 0, out)
    check("wpa2 keeps plain WPA-PSK, no SAE offered",
          any(c.endswith("key_mgmt WPA-PSK") for c in wcalls)
          and not any("SAE" in c for c in wcalls), str(wcalls))
    check("wpa2 keeps ieee80211w 0, no sae_password",
          any("ieee80211w 0" in c for c in wcalls)
          and not any("sae_password" in c for c in wcalls), str(wcalls))

    rc, out = connect("dhcp-retry", ssid="xfinitywifi", psk=None,
                      dhcp_mode="retry")
    check("dhcp retry eventually connects", rc == 0, out)
    check("dhcp retried exactly once",
          len(Path(dhcp_calls).read_text().splitlines()) == 2,
          Path(dhcp_calls).read_text())

    rc, out = connect("dhcp-no-lease", ssid="xfinitywifi", psk=None,
                      dhcp_mode="fail")
    check("dhcp no-lease fails", rc != 0, out)
    check("dhcp no-lease named honestly",
          "DHCP got no lease" in out and "connected:" not in out, out)
    check("dhcp no-lease retried once before failing",
          len(Path(dhcp_calls).read_text().splitlines()) == 2,
          Path(dhcp_calls).read_text())

    rc, out = connect("auth-reject")
    check("auth-reject fails", rc != 0, out)
    check("auth-reject named with status code",
          "refused authentication (status 13)" in out, out)

    rc, out = connect("m3-stall-retry", iw_mode="256")
    mcalls = read_calls()
    check("m3 stall retry connects", rc == 0, out)
    check("m3 stall retry reported connected",
          "connected: Jamaica" in out, out)
    check("m3 stall retried exactly once (two selects)",
          sum("select_network" in c for c in mcalls) == 2,
          str(mcalls))
    check("m3 stall retry drops SAE and PMF",
          any(c.endswith("key_mgmt WPA-PSK") for c in mcalls)
          and any("ieee80211w 0" in c for c in mcalls), str(mcalls))
    check("m3 stall retry is explained",
          "reached message 3" in out and "ladder step 2 of 3" in out,
          out)
    check("m3 stall retry resets group_mgmt to 128-bit BIP",
          any(c.endswith("group_mgmt AES-128-CMAC BIP-GMAC-128")
              for c in mcalls), str(mcalls))
    check("m3 stall retry pairwise CCMP, group CCMP+TKIP",
          any(c.endswith("pairwise CCMP") for c in mcalls)
          and any(c.endswith("group CCMP TKIP") for c in mcalls),
          str(mcalls))

    rc, out = connect("m3-stall-retry-fails", iw_mode="256")
    fcalls = read_calls()
    check("m3 stall retry-fails fails", rc != 0, out)
    check("m3 stall retry-fails walks all three rungs",
          sum("select_network" in c for c in fcalls) == 3,
          str(fcalls))
    check("m3 stall retry-fails shows final error after notes",
          "ladder step 3 of 3" in out
          and out.rindex("error:") > out.index("ladder step 3")
          and "IGTK" in out[out.rindex("error:"):], out)
    check("m3 stall ladder rung 3 is PSK with PMF on",
          any(c.endswith("key_mgmt WPA-PSK") for c in fcalls)
          and fcalls.count("set_network 0 ieee80211w 1") >= 2,
          str(fcalls))
    check("m3 stall retry-fails reset plain profile",
          any(c.endswith("group_mgmt AES-128-CMAC BIP-GMAC-128")
              for c in fcalls)
          and any(c.endswith("pairwise CCMP") for c in fcalls)
          and any(c.endswith("group CCMP TKIP") for c in fcalls),
          str(fcalls))

    rc, out = connect("m3-stall-wpa3", iw_mode="256")
    wcalls2 = read_calls()
    check("m3 stall wpa3 fails", rc != 0, out)
    check("m3 stall wpa3 names IGTK, password accepted",
          "IGTK" in out and "password was accepted" in out, out)
    check("m3 stall wpa3 keeps 256-bit BIP on capable driver",
          any("BIP-GMAC-256" in c and "BIP-CMAC-256" in c
              for c in wcalls2), str(wcalls2))
    check("m3 stall wpa3 never downgrades to plain PSK",
          sum("select_network" in c for c in wcalls2) == 1
          and not any(c.endswith("key_mgmt WPA-PSK") for c in wcalls2),
          str(wcalls2))

    # W4: stored PSK without sae_password must not offer SAE.
    rc, out = connect("stored-psk-no-sae", psk=None)
    scalls = read_calls()
    check("stored-psk-no-sae connects", rc == 0, out)
    check("stored-psk-no-sae offers plain WPA-PSK, no SAE",
          any(c.endswith("key_mgmt WPA-PSK") for c in scalls)
          and not any("SAE" in c for c in scalls), str(scalls))
    check("stored-psk-no-sae keeps ieee80211w 0",
          any("ieee80211w 0" in c for c in scalls), str(scalls))

    rc, out = connect("stored-psk-sae", psk=None)
    scalls = read_calls()
    check("stored-psk-sae connects", rc == 0, out)
    check("stored-psk-sae offers WPA-PSK SAE",
          any("key_mgmt WPA-PSK SAE" in c for c in scalls),
          str(scalls))

    # Jamaica round 2: M4 sent, then disconnect to SCANNING.
    rc, out = connect("m4-ladder", iw_mode="256")
    mcalls = read_calls()
    check("m4 disconnect ladder connects on PMF-on rung",
          rc == 0 and "connected: Jamaica" in out, out)
    check("m4 disconnect walks three rungs",
          sum("select_network" in c for c in mcalls) == 3,
          str(mcalls))
    check("m4 ladder rung 2 plain, rung 3 PMF on, both CCMP",
          "ladder step 2 of 3" in out and "PMF off" in out
          and "ladder step 3 of 3" in out and "PMF on" in out
          and not any("GCMP" in c or "256" in c for c in mcalls),
          out + str(mcalls))

    # Jamaica 2026-12-16 photo: PTK install refused after M4,
    # WRONG_KEY mislabel — ladder must walk, report must not
    # call the password wrong, and every select is preceded by
    # a BSSID-ignore clear (temp-disable is cleared by
    # select_network itself; the ignore list is not).
    rc, out = connect("ptk-ladder", iw_mode="256")
    pcalls = read_calls()
    check("ptk install failure ladders to plain rung and connects",
          rc == 0 and "connected: Jamaica" in out
          and sum("select_network" in c for c in pcalls) == 2, out)
    check("bssid ignore cleared before every select",
          sum(c == "blacklist clear" for c in pcalls)
          == sum("select_network" in c for c in pcalls),
          str(pcalls))

    rc, out = connect("ptk-fails", iw_mode="256")
    pcalls = read_calls()
    check("ptk all rungs fail", rc != 0, out)
    check("ptk final report names PTK install, password accepted",
          "pairwise key (PTK) could not be installed" in out
          and "password was accepted, not wrong" in out
          and "authentication failed" not in out, out)
    check("ptk note names PTK, never group-key/PMF stall",
          "pairwise key (PTK) install was refused" in out
          and "group-key/PMF" not in out, out)
    check("ptk note+report capture alg/keylen",
          "install was refused (alg=5 keylen=32)" in out
          and "refused it, alg=5 keylen=32" in out, out)
    check("pairwise CCMP-only, never GCMP/TKIP pairwise",
          all("pairwise CCMP GCMP" not in c for c in pcalls)
          and any(c.endswith("pairwise CCMP") for c in pcalls),
          str(pcalls))
    check("ptk fails walked three rungs, ignore cleared each time",
          sum("select_network" in c for c in pcalls) == 3
          and sum(c == "blacklist clear" for c in pcalls) == 3,
          str(pcalls))

    # Jamaica ladder hang 2026-12-16: a wedged wpa_cli call
    # must fail its rung (per-call timeout), not eat the whole
    # attempt/host deadline.
    import time as _time
    t0 = _time.time()
    rc, out = connect("wedged-status")
    check("wedged status poll fails rung, ladder connects rung 2",
          rc == 0 and "connected: Jamaica" in out
          and "wpa_cli status timed out" in out
          and "ladder step 2 of 3" in out, out)
    check("wedged status bounded by per-call timeout",
          _time.time() - t0 < 20, f"{_time.time() - t0:.1f}s")

    t0 = _time.time()
    rc, out = connect("wedged-apply")
    check("wedged profile-apply skips rung 2, connects rung 3",
          rc == 0 and "connected: Jamaica" in out
          and "wpa_cli set_network timed out" in out
          and "ladder step 3 of 3" in out, out)
    check("wedged apply bounded by per-call timeout",
          _time.time() - t0 < 20, f"{_time.time() - t0:.1f}s")

    rc, out = connect("m4-fails", iw_mode="256")
    mcalls = read_calls()
    check("m4 disconnect all rungs fail", rc != 0, out)
    check("m4 final report names disconnect reason 7",
          "disconnected after message 4" in out
          and "disconnect reason 7" in out
          and "password was accepted" in out, out)
    check("m4 fails walked three rungs then restored rung 1",
          sum("select_network" in c for c in mcalls) == 3
          and mcalls[-1] == "save_config"
          and any("key_mgmt WPA-PSK SAE" in c
                  for c in mcalls[-8:]), str(mcalls))

    # Stored PSK without sae_password: plain -> PMF-on ladder.
    rc, out = connect("stored-psk-m3", psk=None)
    scalls = read_calls()
    check("stored-psk-m3 connects on PMF-on rung",
          rc == 0 and "connected: Jamaica" in out, out)
    check("stored-psk-m3 ladder is two rungs, never SAE",
          sum("select_network" in c for c in scalls) == 2
          and not any("SAE" in c for c in scalls)
          and "ladder step 2 of 2" in out, out + str(scalls))

    # E5: wired renew validates the named interface.
    rc, out = run_cli(["net", "wired", "renew", "wlan0"])
    check("wired renew refuses wireless iface",
          rc != 0 and "wireless interface, not wired" in out, out)
    rc, out = run_cli(["net", "wired", "renew", "lo"])
    check("wired renew refuses loopback",
          rc != 0 and "loopback" in out, out)
    Path(net_tree, "eth0", "type").write_text("772\n")
    rc, out = run_cli(["net", "wired", "renew", "eth0"])
    check("wired renew refuses non-ethernet type",
          rc != 0 and "not an ethernet interface" in out, out)
    Path(net_tree, "eth0", "type").write_text("1\n")

    # E1: a held per-interface flock blocks the lease round.
    lock_path = os.path.join(lock_dir, "sevyn-net-eth0.lock")
    with open(lock_path, "w") as lf:
        fcntl.flock(lf, fcntl.LOCK_EX | fcntl.LOCK_NB)
        rc, out = run_cli(
            ["net", "wired", "renew", "eth0"],
            extra_env={"SEVYN_NET_LOCK_WAIT_S": "1"})
        check("held DHCP lock blocks wired renew honestly",
              rc != 0 and "another DHCP round on eth0" in out, out)
        check("held DHCP lock means udhcpc never ran",
              Path(dhcp_calls).read_text() == "",
              Path(dhcp_calls).read_text())
    rc, out = run_cli(["net", "wired", "renew", "eth0"])
    check("released DHCP lock lets wired renew succeed",
          rc == 0 and "DHCP lease renewed on eth0" in out, out)

    # E2: resume renews wired even when wifi already renewed.
    rc, out = run_cli(["net", "resume"], scenario="resume")
    dhcp_ifaces = [l.split()[-1] for l in
                   Path(dhcp_calls).read_text().splitlines()]
    check("resume renews wifi and wired DHCP",
          rc == 0 and "wlan0" in dhcp_ifaces
          and "eth0" in dhcp_ifaces, out + str(dhcp_ifaces))
    check("resume logs the wired renewal",
          "DHCP lease renewed on eth0" in out, out)

    # Automatic scanning: the CLI scan gate every surface shares.
    scan_env = {"SEVYN_WIFI_SCAN_WAIT_S": "0"}
    rc, out = run_cli(["net", "wifi", "scan"], extra_env=scan_env)
    check("scan lists networks", rc == 0 and "Jamaica" in out
          and "xfinitywifi" in out, out)
    rc, out = run_cli(["net", "wifi", "scan"],
                      scenario="hidden-scan", extra_env=scan_env)
    check("hidden SSID lists as Hidden network, no raw escapes",
          rc == 0 and "Hidden network" in out
          and "\\x00" not in out, out)
    check("scan issues scan then scan_results",
          read_calls().count("scan") == 1
          and "scan_results" in read_calls(), str(read_calls()))

    rc, out = run_cli(["net", "wifi", "scan"], scenario="scan-busy",
                      extra_env=scan_env)
    check("FAIL-BUSY scan fails honestly",
          rc != 0 and "FAIL-BUSY" in out, out)
    check("FAIL-BUSY never reads stale scan_results",
          "scan_results" not in read_calls() and "Jamaica" not in out,
          out + str(read_calls()))

    for wpa_state in ("AUTHENTICATING", "ASSOCIATING",
                      "4WAY_HANDSHAKE", "GROUP_HANDSHAKE"):
        rc, out = run_cli(["net", "wifi", "scan"], extra_env=scan_env,
                          state=f"wpa:{wpa_state}")
        check(f"scan deferred while {wpa_state}",
              rc != 0 and "deferred" in out and wpa_state in out, out)
        check(f"no scan issued while {wpa_state}",
              "scan" not in read_calls()
              and "disconnect" not in read_calls(), str(read_calls()))

    scan_lock_path = os.path.join(lock_dir, "sevyn-wifi-scan.lock")
    with open(scan_lock_path, "w") as lf:
        fcntl.flock(lf, fcntl.LOCK_EX | fcntl.LOCK_NB)
        rc, out = run_cli(["net", "wifi", "scan"], extra_env=scan_env)
        check("held scan lock fails fast (no duplicate scan)",
              rc != 0 and "already in progress" in out
              and "scan" not in read_calls(), out + str(read_calls()))
    rc, out = run_cli(["net", "wifi", "scan"], extra_env=scan_env)
    check("released scan lock lets the scan run",
          rc == 0 and "Jamaica" in out, out)

    connect_lock_path = os.path.join(lock_dir,
                                     "sevyn-wifi-connect.lock")
    with open(connect_lock_path, "w") as lf:
        fcntl.flock(lf, fcntl.LOCK_EX | fcntl.LOCK_NB)
        rc, out = run_cli(["net", "wifi", "scan"],
                          extra_env=scan_env)
        check("scan deferred while connect lock held",
              rc != 0 and "deferred" in out
              and "scan" not in read_calls(),
              out + str(read_calls()))
        rc, out = connect("wpa2")
        check("second connect fails fast while lock held",
              rc != 0 and "connect already in progress" in out,
              out)
    rc, out = run_cli(["net", "wifi", "scan"], extra_env=scan_env)
    check("released connect lock lets the scan run",
          rc == 0 and "Jamaica" in out, out)

    # Log readability (Jamaica 2026-12-17): -dd tail was all
    # BSS flush_by_age; default log filters noise, grep is the
    # Terminal's missing grep, raw keeps the old tail.
    Path(log).write_text(
        "wlan0: BSS: flush_by_age: BSS fa:d0:0e:02:cc:f5 age 30\n"
        "wlan0: nl80211: survey data missing\n"
        "wlan0: WPA: RX message 3 of 4-Way Handshake from fa:d0:0e:02:cc:f5\n"
        "wlan0: WPA: Failed to set PTK to the driver (alg=5 keylen=32)\n"
        "wlan0: CTRL-EVENT-DISCONNECTED bssid=fa:d0:0e:02:cc:f5 reason=1 locally_generated=1\n"
        "wlan0: BSS: flush_by_age: BSS aa:bb age 31\n"
        "wlan0: WPA: Key negotiation completed with fa:d0:0e:02:cc:f5\n")
    rc, out = run_cli(["net", "wifi", "log"])
    check("log default filters BSS/nl80211 noise, keeps signal",
          rc == 0 and "flush_by_age" not in out
          and "Failed to set PTK" in out
          and "CTRL-EVENT-DISCONNECTED" in out, out)
    rc, out = run_cli(["net", "wifi", "log", "grep",
                       "PTK|Key negotiation|DISCONNECTED|Jamaica"])
    check("log grep alternation finds PTK/negotiation/disconnect",
          rc == 0 and "Failed to set PTK" in out
          and "Key negotiation completed" in out
          and "CTRL-EVENT-DISCONNECTED" in out
          and "flush_by_age" not in out, out)
    rc, out = run_cli(["net", "wifi", "log", "raw", "2"])
    check("log raw keeps unfiltered tail",
          rc == 0 and "flush_by_age" in out, out)
    rc, out = run_cli(["net", "wifi", "log", "grep"])
    check("log grep without pattern errors with example",
          rc != 0 and "log grep" in out, out)

    # Enterprise 802.1X (2026-12-24): scan classification,
    # PEAP/TTLS profiles, missing-credential refusal, stored
    # reconnect, class-change recreation, EAP failure verdict.
    rc, out = run_cli(["net", "wifi", "scan"],
                      scenario="enterprise-scan",
                      extra_env={"SEVYN_WIFI_SCAN_WAIT_S": "0"})
    check("enterprise scan row is secured/enterprise",
          rc == 0 and "CorpNet\t-50\tsecured\tenterprise" in out, out)
    check("FT-EAP scan row is secured/enterprise",
          "Campus\t-65\tsecured\tenterprise" in out, out)

    # Short (7-char) password: the PSK 8-63 rule must not refuse
    # an enterprise password.
    rc, out = connect("enterprise-peap", ssid="CorpNet", psk="s3cret!",
                      extra_args=["--identity", "alice@example.com",
                                  "--domain", "example.com"])
    ecalls = read_calls()
    check("enterprise PEAP connects", rc == 0
          and "connected: CorpNet" in out, out)
    check("PEAP profile: WPA-EAP/eap/identity/password/phase1/phase2",
          any(c.endswith("key_mgmt WPA-EAP") for c in ecalls)
          and any(c.endswith("eap PEAP") for c in ecalls)
          and any('identity "alice@example.com"' in c for c in ecalls)
          and any('password "s3cret!"' in c for c in ecalls)
          and any('phase1 "peaplabel=0"' in c for c in ecalls)
          and any('phase2 "auth=MSCHAPV2"' in c for c in ecalls),
          str(ecalls))
    check("PEAP profile: PMF on, CCMP pairwise, group CCMP+TKIP",
          any("ieee80211w 1" in c for c in ecalls)
          and any(c.endswith("pairwise CCMP") for c in ecalls)
          and any(c.endswith("group CCMP TKIP") for c in ecalls)
          and any(c.endswith(
              "group_mgmt AES-128-CMAC BIP-GMAC-128") for c in ecalls)
          and any(c.endswith("bssid any") for c in ecalls)
          and "save_config" in ecalls, str(ecalls))
    check("PEAP domain writes anonymous identity + suffix match",
          any('anonymous_identity "anonymous@example.com"' in c
              for c in ecalls)
          and any('domain_suffix_match "example.com"' in c
                  for c in ecalls), str(ecalls))
    check("PEAP without CA cert says server cert not verified",
          "enterprise server certificate not verified" in out, out)
    check("connect prints captive lines (probe off -> unknown)",
          "captive: unknown" in out and "portal: none" in out, out)

    # Flags in any order, password as a bare positional between
    # them; --ca-cert silences the unverified note.
    rc, out = connect("enterprise-ttls", ssid="CorpNet", psk=None,
                      extra_args=["--identity", "bob", "hunter2pass",
                                  "--eap", "ttls",
                                  "--ca-cert", "/tmp/ca.pem"])
    ecalls = read_calls()
    check("enterprise TTLS connects", rc == 0
          and "connected: CorpNet" in out, out)
    check("TTLS profile: eap TTLS, phase2 auth=PAP, ca_cert set",
          any(c.endswith("eap TTLS") for c in ecalls)
          and any('phase2 "auth=PAP"' in c for c in ecalls)
          and any('ca_cert "/tmp/ca.pem"' in c for c in ecalls)
          and any('identity "bob"' in c for c in ecalls)
          and any('password "hunter2pass"' in c for c in ecalls),
          str(ecalls))
    check("TTLS with CA cert has no unverified note",
          "not verified" not in out, out)

    rc, out = connect("enterprise-no-username", ssid="CorpNet",
                      psk="whatever1")
    check("enterprise without username refuses by name",
          rc != 0 and "username required for CorpNet "
          "(enterprise network)" in out, out)
    check("username-required creates no entry",
          not any("add_network" in c for c in read_calls())
          and not any("set_network" in c for c in read_calls()),
          str(read_calls()))

    rc, out = connect("enterprise-no-password", ssid="CorpNet",
                      psk=None,
                      extra_args=["--identity", "alice"])
    check("enterprise without password refuses by name",
          rc != 0 and "password required for CorpNet" in out, out)
    check("password-required creates no entry",
          not any("add_network" in c for c in read_calls()),
          str(read_calls()))

    rc, out = connect("stored-enterprise", ssid="CorpNet", psk=None)
    ecalls = read_calls()
    check("stored enterprise reconnects with no arguments",
          rc == 0 and "connected: CorpNet" in out, out)
    check("stored enterprise keeps stored identity/password/method",
          any(c.endswith("key_mgmt WPA-EAP") for c in ecalls)
          and not any(c.startswith("set_network 0 identity ")
                      for c in ecalls)
          and not any(c.startswith("set_network 0 password ")
                      for c in ecalls)
          and not any(c.startswith("set_network 0 eap ")
                      for c in ecalls), str(ecalls))

    rc, out = connect("enterprise-recreate", ssid="CorpNet",
                      psk="new-secret",
                      extra_args=["--identity", "alice"])
    ecalls = read_calls()
    check("class change (PSK entry -> enterprise) recreates entry",
          rc == 0 and "connected: CorpNet" in out
          and "remove_network 0" in ecalls
          and "add_network" in ecalls
          and ecalls.index("remove_network 0")
          < ecalls.index("add_network"), out + str(ecalls))

    rc, out = connect("eap-failure", ssid="CorpNet", psk="wrong",
                      extra_args=["--identity", "alice"])
    check("EAP failure named enterprise authentication failed",
          rc != 0 and "enterprise authentication failed" in out
          and "check the username, password" in out, out)
    check("EAP failure is not a wrong-PSK/handshake verdict",
          "wrong password is the usual cause" not in out
          and "association timed out" not in out
          and sum("select_network" in c
                  for c in read_calls()) == 1, out)

    # Captive portal: local HTTP server stands in for the
    # generate_204 endpoint and the RFC 8908 API.
    class ProbeHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path == "/generate_204":
                self.send_response(204)
                self.end_headers()
            elif self.path == "/redirect":
                self.send_response(302)
                self.send_header("Location", "/portal-signin")
                self.end_headers()
            elif self.path == "/capport":
                body = (b'{"captive": true, "user-portal-url": '
                        b'"https://portal.example.com/signin"}')
                self.send_response(200)
                self.send_header("Content-Type",
                                 "application/captive+json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                body = b"<html>sign in</html>"
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

    probe_server = http.server.ThreadingHTTPServer(
        ("127.0.0.1", 0), ProbeHandler)
    probe_port = probe_server.server_address[1]
    threading.Thread(target=probe_server.serve_forever,
                     daemon=True).start()
    probe_base = f"http://127.0.0.1:{probe_port}"

    rc, out = connect(
        "captive-302", ssid="xfinitywifi", psk=None,
        extra_env={"SEVYN_CAPTIVE_PROBE": "on",
                   "SEVYN_CAPTIVE_PROBE_URL": probe_base + "/redirect"})
    check("captive 302 connect prints captive yes + portal",
          rc == 0 and "captive: yes" in out
          and f"portal: {probe_base}/portal-signin" in out, out)
    check("captive 302 connect notes sign-in required",
          "sign-in required" in out, out)

    rc, out = run_cli(["net", "wifi", "status"],
                      scenario="captive-connected")
    check("status shows cached captive verdict without probing",
          rc == 0 and "captive: yes" in out
          and f"portal: {probe_base}/portal-signin" in out, out)

    rc, out = run_cli(
        ["net", "wifi", "captive"], scenario="captive-connected",
        extra_env={"SEVYN_CAPTIVE_PROBE": "on",
                   "SEVYN_CAPTIVE_PROBE_URL":
                       probe_base + "/generate_204"})
    check("captive verb 204 -> captive no, exit 0",
          rc == 0 and "captive: no" in out
          and "portal: none" in out, out)
    rc, out = run_cli(["net", "wifi", "status"],
                      scenario="captive-connected")
    check("status cache updated by captive verb",
          "captive: no" in out and "portal: none" in out, out)

    # RFC 8908 capport wins over generate_204 (which says 204).
    Path(capport_file).write_text(probe_base + "/capport\n")
    rc, out = run_cli(
        ["net", "wifi", "captive"], scenario="captive-connected",
        extra_env={"SEVYN_CAPTIVE_PROBE": "on",
                   "SEVYN_CAPTIVE_PROBE_URL":
                       probe_base + "/generate_204",
                   "SEVYN_CAPTIVE_CAPPORT_FILE": capport_file})
    check("capport JSON captive true -> portal from user-portal-url",
          rc == 0 and "captive: yes" in out
          and "portal: https://portal.example.com/signin" in out,
          out)

    rc, out = run_cli(
        ["net", "wifi", "captive"], scenario="captive-connected",
        extra_env={"SEVYN_CAPTIVE_PROBE": "on",
                   "SEVYN_CAPTIVE_PROBE_URL":
                       probe_base + "/portal-page"})
    check("captive verb 200 -> captive yes, portal is probe URL",
          rc == 0 and "captive: yes" in out
          and f"portal: {probe_base}/portal-page" in out, out)

    rc, out = run_cli(["net", "wifi", "disconnect"],
                      scenario="captive-connected")
    check("disconnect clears the captive cache",
          rc == 0 and not Path(captive_state).exists(), out)

    rc, out = run_cli(["net", "wifi", "captive"])
    check("captive verb not associated -> unknown, exit 1",
          rc != 0 and "captive: unknown" in out
          and "portal: none" in out, out)
    probe_server.shutdown()

    # Host deadline pin: wifi connect gets 150s (scan + ladder
    # + DHCP + margin); 90s let a wedged rung eat the attempt.
    host_cc = (HERE.parent / "rn" / "host" /
               "sevyn-rn-host.cc").read_text()
    # Whitespace-tolerant: the ternary is formatted across
    # lines in the host source.
    import re as _re
    check("host wifi-connect deadline is 150s",
          _re.search(r"isWifiConnect\s*\?\s*150\b", host_cc)
          is not None, "deadline pin")
    menu_ts = (HERE.parent / "shell" / "src" /
               "wifi-menu.ts").read_text()
    check("wifiConnectError maps 124 and skips note lines",
          "code === 124" in menu_ts
          and 'startsWith("note:")' in menu_ts, "ui verdict pin")

    # Auto-connect DHCP watcher (Jamaica 2026-12-17): associated
    # COMPLETED with no IPv4 (fake wlan0 has none on the host)
    # must DHCP without a manual reconnect; DISCONNECTED must
    # not; a held connect lock defers to the manual path.
    once_env = {"SEVYN_WIFI_DHCP_WATCH": "once",
                "SEVYN_UDHCPC_LEASE_DIR": tmp}
    rc, out = run_cli(["net", "announce"], scenario="resume",
                      extra_env=once_env)
    check("auto-connect COMPLETED no address DHCPs on announce",
          Path(dhcp_calls).read_text().splitlines() == ["udhcpc wlan0"],
          out + Path(dhcp_calls).read_text())
    check("auto-connect DHCP named in output",
          "auto-connect, no address" in out, out)
    rc, out = run_cli(["net", "announce"], extra_env=once_env)
    check("disconnected auto-connect never DHCPs",
          Path(dhcp_calls).read_text() == "", out)
    with open(connect_lock_path, "w") as lf:
        fcntl.flock(lf, fcntl.LOCK_EX | fcntl.LOCK_NB)
        rc, out = run_cli(["net", "announce"], scenario="resume",
                          extra_env=once_env)
        check("watcher defers while manual connect holds lock",
              Path(dhcp_calls).read_text() == "", out)
    # Forked watcher: singleton across announces, DHCPs on its
    # first pass, pid recorded in the lock file.
    watch_env = {"SEVYN_WIFI_DHCP_WATCH": "1",
                 "SEVYN_UDHCPC_LEASE_DIR": tmp,
                 "SEVYN_NET_LOG": os.path.join(tmp, "net.log")}
    run_cli(["net", "announce"], scenario="resume",
            extra_env=watch_env)
    deadline = time.time() + 10
    while time.time() < deadline and \
            not Path(dhcp_calls).read_text().strip():
        time.sleep(0.1)
    check("forked watcher DHCPs auto-connect without reconnect",
          Path(dhcp_calls).read_text().splitlines() == ["udhcpc wlan0"],
          Path(dhcp_calls).read_text())
    watch_lock = os.path.join(lock_dir, "sevyn-wifi-dhcp-watch.lock")
    watcher_pid = int(Path(watch_lock).read_text().strip() or 0)
    check("watcher pid recorded", watcher_pid > 1, str(watcher_pid))
    # Second announce while watcher alive: no second watcher,
    # no immediate second DHCP round (watcher is in its poll
    # sleep; dhcp_calls was truncated by run_cli, so any line
    # here would be a duplicate round).
    run_cli(["net", "announce"], scenario="resume",
            extra_env=watch_env)
    time.sleep(0.5)
    check("second announce spawns no duplicate watcher round",
          Path(dhcp_calls).read_text() == "",
          Path(dhcp_calls).read_text())
    if watcher_pid > 1:
        os.kill(watcher_pid, signal.SIGTERM)

    if FAILURES:
        print(f"\n{len(FAILURES)} FAILURES")
        return 1
    print("\nall wifi connect-reporting checks pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
