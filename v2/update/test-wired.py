#!/usr/bin/env python3
"""Host-side tests for wired DHCP (`sevyn net wired renew`,
`sevyn net resume` wired fallback, and the init link monitor).

Mac ethernet, 2026-12-15: the cable gave no internet. DHCP was a
single boot-time pass with no carrier wait, no link-up retry, and
no lease renewal, and there was no manual wired verb at all — a
cable plugged in after boot never got a lease. The fix: init
brings interfaces up, waits bounded for carrier, and runs a
background monitor (DHCP on link-up, backoff retry, renewal at
lease half-life); the CLI gains `sevyn net wired renew`; resume's
wired fallback no longer requires an existing address.

This drives the real CLI against a fake sysfs net tree
(SEVYN_SYS_CLASS_NET with carrier/operstate files) and a mock
udhcpc (SEVYN_UDHCPC), plus static guards on the init heredoc in
build-genesis-image.sh (the monitor itself is guest-proven).

Scenarios:
  carrier-up      lease round runs, success named with interface
  carrier-down    plain no-carrier verdict, DHCP never attempted
  carrier-late    carrier appears during the bounded wait -> lease
  no-wired        clean unavailable, DHCP never attempted
  prefer-carrier  carrier-up wired wins over carrier-down wired
  wireless-enx    a wireless enx* is not treated as wired
  dhcp-no-lease   honest failure after the shared retry
  named-iface     explicit interface honored; bogus one refused
  resume-wired    resume renews an address-less wired interface
  resume-no-carrier
                  resume logs the skip instead of staying silent
  init-monitor    init heredoc carries carrier wait + monitor +
                  renewal, and parses as sh; udhcpc.script records
                  lease expiry and keeps a valid address through
                  deconfig
  hardening       per-interface flock (rc2 deferral while held),
                  monitor supervisor respawn + pidfile, route
                  metric wired 10 / wifi 100, default-route
                  verification, wired-preferred atomic
                  resolv.conf, late-wifi poll, b43 sentinel

Run: python3 v2/update/test-wired.py
Exit 0 = all checks pass.
"""
import os
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
SEVYN_C = HERE / "sevyn.c"
BUILD_SH = HERE.parent / "image" / "build-genesis-image.sh"

FAILURES = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok: {name}")
    else:
        print(f"FAIL: {name} {detail}")
        FAILURES.append(name)


MOCK_UDHCPC = r"""#!/usr/bin/env python3
import os, sys
mode = os.environ.get("MOCK_DHCP_MODE", "success")
calls = os.environ.get("MOCK_DHCP_CALLS", "")
if calls:
    with open(calls, "a") as f:
        f.write(" ".join(sys.argv[1:]) + "\n")
if mode == "fail":
    print("udhcpc: no lease, failing")
    sys.exit(1)
print("udhcpc: lease obtained")
"""


def main():
    tmp = tempfile.mkdtemp(prefix="sevyn-wired-test-")
    binary = os.path.join(tmp, "sevyn")
    subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", binary, str(SEVYN_C),
         "-lssl", "-lcrypto", "-lz"],
        check=True,
    )
    mock_dhcp = os.path.join(tmp, "udhcpc")
    Path(mock_dhcp).write_text(MOCK_UDHCPC)
    os.chmod(mock_dhcp, 0o755)
    dhcp_calls = os.path.join(tmp, "dhcp-calls.txt")

    def run(argv, ifaces, dhcp_mode="success", wait_s="0"):
        """ifaces: {name: (carrier, operstate, wireless)}; carrier
        None means no carrier file (driver does not report it)."""
        net_tree = tempfile.mkdtemp(dir=tmp, prefix="net-")
        for name, (carrier, operstate, wireless) in ifaces.items():
            d = os.path.join(net_tree, name)
            os.makedirs(d)
            if carrier is not None:
                Path(d, "carrier").write_text(f"{carrier}\n")
            if operstate is not None:
                Path(d, "operstate").write_text(f"{operstate}\n")
            if wireless:
                os.makedirs(os.path.join(d, "wireless"))
        Path(dhcp_calls).write_text("")
        env = dict(os.environ)
        env.update({
            "SEVYN_SYS_CLASS_NET": net_tree,
            "SEVYN_UDHCPC": mock_dhcp,
            "MOCK_DHCP_MODE": dhcp_mode,
            "MOCK_DHCP_CALLS": dhcp_calls,
            "SEVYN_WIRED_CARRIER_WAIT_S": wait_s,
            "SEVYN_STATUS_SOCK": os.path.join(tmp, "no-statusd.sock"),
            "SEVYN_NET_LOCK_DIR": tmp,
        })
        r = subprocess.run(
            [binary] + argv, env=env, capture_output=True, text=True,
            timeout=60,
        )
        calls = Path(dhcp_calls).read_text().splitlines()
        return r.returncode, r.stdout + r.stderr, calls, net_tree

    up = (1, "up", False)
    down = (0, "down", False)

    rc, out, calls, _ = run(["net", "wired", "renew"], {"enp3s0": up})
    check("carrier-up renew succeeds", rc == 0, out)
    check("carrier-up names interface and lease",
          "interface enp3s0" in out
          and "DHCP lease renewed on enp3s0" in out, out)
    check("carrier-up ran one DHCP round on the wired iface",
          len(calls) == 1 and "-i enp3s0" in calls[0], str(calls))

    rc, out, calls, _ = run(["net", "wired", "renew"], {"enp3s0": down})
    check("carrier-down renew fails", rc != 0, out)
    check("carrier-down named plainly with the cable check",
          "no carrier on enp3s0" in out and "LAN port" in out, out)
    check("carrier-down never attempts DHCP", calls == [], str(calls))

    # Carrier appears ~1.2s into a 5s wait (gigabit negotiation).
    net_tree = tempfile.mkdtemp(dir=tmp, prefix="net-late-")
    d = os.path.join(net_tree, "eth0")
    os.makedirs(d)
    Path(d, "carrier").write_text("0\n")
    Path(d, "operstate").write_text("down\n")
    Path(dhcp_calls).write_text("")

    def plug_in():
        time.sleep(1.2)
        Path(d, "carrier").write_text("1\n")
        Path(d, "operstate").write_text("up\n")

    threading.Thread(target=plug_in, daemon=True).start()
    env = dict(os.environ)
    env.update({
        "SEVYN_SYS_CLASS_NET": net_tree,
        "SEVYN_UDHCPC": mock_dhcp,
        "MOCK_DHCP_MODE": "success",
        "MOCK_DHCP_CALLS": dhcp_calls,
        "SEVYN_WIRED_CARRIER_WAIT_S": "5",
        "SEVYN_STATUS_SOCK": os.path.join(tmp, "no-statusd.sock"),
        "SEVYN_NET_LOCK_DIR": tmp,
    })
    r = subprocess.run([binary, "net", "wired", "renew"], env=env,
                       capture_output=True, text=True, timeout=60)
    out = r.stdout + r.stderr
    check("carrier-late renew succeeds after negotiation wait",
          r.returncode == 0 and "DHCP lease renewed on eth0" in out,
          out)

    rc, out, calls, _ = run(["net", "wired", "renew"],
                            {"wlan0": (1, "up", True)})
    check("no wired hardware is a clean unavailable",
          rc != 0 and "unavailable (no wired interface)" in out, out)
    check("no-wired never attempts DHCP", calls == [], str(calls))

    rc, out, calls, _ = run(["net", "wired", "renew"],
                            {"eth0": down, "enp2s0": up})
    check("carrier-up wired preferred over carrier-down",
          rc == 0 and "interface enp2s0" in out, out)

    rc, out, calls, _ = run(
        ["net", "wired", "renew"],
        {"enx001122334455": (1, "up", True), "eth0": down})
    check("wireless enx is not wired (eth0 chosen, no carrier)",
          rc != 0 and "interface eth0" in out
          and "no carrier on eth0" in out, out)

    rc, out, calls, _ = run(["net", "wired", "renew"], {"eth0": up},
                            dhcp_mode="fail")
    check("dhcp no-lease fails honestly",
          rc != 0 and "got no lease" in out, out)
    check("dhcp no-lease retried once before failing",
          len(calls) == 2, str(calls))

    rc, out, calls, _ = run(["net", "wired", "renew", "eth9"],
                            {"eth0": up, "eth9": up})
    check("named interface honored",
          rc == 0 and "interface eth9" in out
          and len(calls) == 1 and "-i eth9" in calls[0],
          out + str(calls))

    rc, out, calls, _ = run(["net", "wired", "renew", "nosuch0"],
                            {"eth0": up})
    check("bogus named interface refused, no DHCP",
          rc != 0 and "no such interface nosuch0" in out
          and calls == [], out + str(calls))

    # Resume: no wifi, wired with carrier but no address (the fake
    # interface has none) — the old fallback silently skipped it.
    rc, out, calls, _ = run(["net", "resume"], {"enp3s0": up})
    check("resume renews address-less wired interface",
          rc == 0
          and "net resume: DHCP lease renewed on enp3s0" in out, out)
    check("resume wired DHCP actually ran",
          len(calls) == 1 and "-i enp3s0" in calls[0], str(calls))

    rc, out, calls, _ = run(["net", "resume"], {"enp3s0": down})
    check("resume logs wired no-carrier skip, still exits 0",
          rc == 0 and "has no carrier" in out and calls == [],
          out + str(calls))

    rc, out, calls, _ = run(["net", "wired"], {"eth0": up})
    check("net wired without a verb is usage, not a lease",
          rc != 0 and calls == [], out + str(calls))

    # Init monitor guards: the heredoc in build-genesis-image.sh is
    # the guest init; assert the wired pieces are present and the
    # extracted init + udhcpc.script parse as sh.
    build = BUILD_SH.read_text()
    for needle, label in [
        ("sevyn_net_monitor", "init link monitor present"),
        ("waiting up to 6s for carrier", "boot carrier wait present"),
        ("lease_renew_at", "lease renewal present"),
        ("retry in ${_delay}s", "backoff retry logging present"),
        ("sevyn-net-monitor started", "monitor start marker present"),
        ("/run/udhcpc-$interface.lease", "lease expiry recorded"),
        ("route del default dev", "stale gateway replaced"),
        ("/run/sevyn-net-$_iface.lock", "per-interface DHCP lock present"),
        ("flock -w", "bounded flock wait present"),
        ("lock busy", "lock-busy deferral present"),
        ("carrier up during DHCP", "carrier recheck after DHCP present"),
        ("sevyn_net_monitor_supervisor", "monitor supervisor present"),
        ("/run/sevyn-net-monitor.pid", "monitor pidfile present"),
        ("wifi_late_poll", "late-wifi poller present"),
        (".sevyn-b43-installed", "b43 completion sentinel present"),
        (".sevyn-bcm4360-installed", "bcm4360 completion sentinel present"),
        ("insmod /data/firmware/bcm4360/bcm4360.ko",
         "bcm4360 on-device module load present"),
        ("0x43a0|0x43a1|0x43a2|0x4360",
         "bcm4360 family match present"),
        ("metric \"$_metric\"", "route metric present"),
        ("_metric=100", "wifi metric 100 present"),
        ("_metric=10", "wired metric 10 present"),
        ("no default route via $interface", "default-route verify present"),
        ("resolv.conf.tmp.$$", "atomic resolv.conf tmp present"),
        ("keeping wired resolv.conf", "wired-preferred resolv.conf present"),
    ]:
        check(label, needle in build, needle)

    def extract(start_marker, end_marker):
        a = build.index(start_marker) + len(start_marker)
        b = build.index(end_marker, a)
        return build[a:b]

    init = extract('cat >"$STAGE/init" <<\'EOF\'\n', "\nEOF\n")
    init_path = os.path.join(tmp, "init-extracted.sh")
    Path(init_path).write_text(init)
    r = subprocess.run(["sh", "-n", init_path],
                       capture_output=True, text=True)
    check("extracted init parses as sh", r.returncode == 0, r.stderr)
    check("boot DHCP lease line kept for harness asserts",
          'M7 init: DHCP lease on $iface' in init, "")

    script = extract(
        'cat >"$STAGE/etc/udhcpc.script" <<\'UDHCPC_EOF\'\n',
        "\nUDHCPC_EOF\n")
    script_path = os.path.join(tmp, "udhcpc-extracted.sh")
    Path(script_path).write_text(script)
    r = subprocess.run(["sh", "-n", script_path],
                       capture_output=True, text=True)
    check("extracted udhcpc.script parses as sh",
          r.returncode == 0, r.stderr)
    check("deconfig keeps a still-valid lease address",
          "_expiry\" -le \"$_now" in script, script)


    # Monitor simulation: extract the init network functions, point
    # them at a fake sysfs + mock busybox/sevyn, flip carrier
    # down->up (cable plugged in after boot) and assert DHCP runs;
    # flip down->up again (cable moved) and assert it revalidates.
    mon_dir = tempfile.mkdtemp(dir=tmp, prefix="monitor-")
    mon_net = os.path.join(mon_dir, "net")
    os.makedirs(os.path.join(mon_net, "eth0"))
    Path(mon_net, "eth0", "carrier").write_text("0\n")
    Path(mon_net, "eth0", "operstate").write_text("down\n")
    mon_calls = os.path.join(mon_dir, "calls.txt")
    Path(mon_calls).write_text("")
    mock_busybox = os.path.join(mon_dir, "busybox")
    Path(mock_busybox).write_text(
        "#!/bin/sh\n"
        "cmd=$1; shift\n"
        "case \"$cmd\" in\n"
        "  ifconfig)\n"
        "    if [ \"$2\" = up ]; then exit 0; fi\n"
        f"    if [ -f {mon_dir}/udhcpc-eth0.lease ]; then\n"
        "      echo \"eth0 Link encap:Ethernet\"\n"
        "      echo \" inet addr:192.168.1.50 Bcast:192.168.1.255 Mask:255.255.255.0\"\n"
        "    fi;;\n"
        "  udhcpc)\n"
        f"    echo \"udhcpc $*\" >> {mon_calls}\n"
        f"    printf '%s %s\\n' \"$(( $(date +%s) + 3600 ))\" 3600 > {mon_dir}/udhcpc-eth0.lease\n"
        "    exit 0;;\n"
        "  date|wc|tail) exec \"$cmd\" \"$@\";;\n"
        "  flock) exec flock \"$@\";;\n"
        "esac\n"
    )
    os.chmod(mock_busybox, 0o755)
    mock_sevyn = os.path.join(mon_dir, "sevyn")
    Path(mock_sevyn).write_text(
        "#!/bin/sh\n"
        f"echo \"sevyn $*\" >> {mon_calls}\n"
    )
    os.chmod(mock_sevyn, 0o755)
    funcs = extract("net_log() {", "# Bring every interface up first:")
    funcs = "net_log() {" + funcs
    funcs = funcs.replace("/bin/busybox", mock_busybox)
    funcs = funcs.replace("/sys/class/net", mon_net)
    funcs = funcs.replace("/run/sevyn-net", os.path.join(mon_dir, "state"))
    funcs = funcs.replace("/run/.sevyn-flock-probe.lock",
                          os.path.join(mon_dir, "flock-probe.lock"))
    funcs = funcs.replace("/run/udhcpc-", os.path.join(mon_dir, "udhcpc-"))
    funcs = funcs.replace("/usr/local/bin/sevyn", mock_sevyn)
    funcs = funcs.replace("/tmp/udhcpc.log",
                          os.path.join(mon_dir, "udhcpc.log"))
    funcs = funcs.replace("/tmp/.sevyn-net.log",
                          os.path.join(mon_dir, ".net.log"))
    funcs = funcs.replace("sleep 2", "sleep 0.2")
    os.makedirs(os.path.join(mon_dir, "state"))
    mon_script = os.path.join(mon_dir, "monitor.sh")
    Path(mon_script).write_text(
        f"NET_LOG={mon_dir}/sevyn-net.log\n" + funcs
        + "\nsevyn_net_monitor\n")
    proc = subprocess.Popen(["sh", mon_script],
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL)
    try:
        def udhcpc_calls():
            return [l for l in Path(mon_calls).read_text().splitlines()
                    if l.startswith("udhcpc")]

        def wait_calls(n, timeout=6):
            deadline = time.time() + timeout
            while time.time() < deadline:
                if len(udhcpc_calls()) >= n:
                    return True
                time.sleep(0.1)
            return False

        time.sleep(0.7)
        check("monitor does not DHCP with no carrier",
              udhcpc_calls() == [], str(udhcpc_calls()))
        Path(mon_net, "eth0", "carrier").write_text("1\n")
        Path(mon_net, "eth0", "operstate").write_text("up\n")
        check("monitor DHCPs on carrier up (cable after boot)",
              wait_calls(1), Path(mon_calls).read_text())
        mon_log = Path(mon_dir, "sevyn-net.log").read_text() \
            if Path(mon_dir, "sevyn-net.log").exists() else ""
        check("monitor logs carrier transition and lease",
              "carrier up" in mon_log and "DHCP lease" in mon_log,
              mon_log)
        Path(mon_net, "eth0", "carrier").write_text("0\n")
        Path(mon_net, "eth0", "operstate").write_text("down\n")
        time.sleep(0.7)
        Path(mon_net, "eth0", "carrier").write_text("1\n")
        Path(mon_net, "eth0", "operstate").write_text("up\n")
        check("monitor revalidates on replug (cable moved)",
              wait_calls(2), Path(mon_calls).read_text())
    finally:
        proc.kill()
        proc.wait(timeout=10)

    # Lock simulation: hold the per-interface flock from the host
    # (as the C side would), dhcp_try with a 1s bounded wait must
    # defer with rc 2 and never run udhcpc; released, it leases.
    import fcntl
    lock_path = os.path.join(mon_dir, "state-eth0.lock")
    lock_script = os.path.join(mon_dir, "lock-try.sh")
    Path(lock_script).write_text(
        f"NET_LOG={mon_dir}/sevyn-net.log\n" + funcs
        + "\ndhcp_try eth0 1\n")
    before = len(udhcpc_calls())
    with open(lock_path, "a+") as lock_f:
        fcntl.flock(lock_f, fcntl.LOCK_EX)
        r = subprocess.run(["sh", lock_script], capture_output=True,
                           text=True, timeout=30)
        check("dhcp_try defers rc2 while lock held, no udhcpc",
              r.returncode == 2 and len(udhcpc_calls()) == before,
              f"rc={r.returncode} calls={udhcpc_calls()}")
    r = subprocess.run(["sh", lock_script], capture_output=True,
                       text=True, timeout=30)
    check("dhcp_try leases once lock released",
          r.returncode == 0 and len(udhcpc_calls()) == before + 1,
          f"rc={r.returncode} calls={udhcpc_calls()}")

    # Supervisor simulation: monitor exits once, supervisor must
    # respawn it and republish the pidfile.
    sup_dir = tempfile.mkdtemp(dir=tmp, prefix="supervisor-")
    sup_funcs = funcs.replace('sleep "$_delay"', "sleep 0.2")
    sup_script = os.path.join(sup_dir, "supervisor.sh")
    Path(sup_script).write_text(
        f"NET_LOG={sup_dir}/sevyn-net.log\n" + sup_funcs + "\n"
        "sevyn_net_monitor() {\n"
        f"  _n=$(cat {sup_dir}/runs 2>/dev/null || echo 0)\n"
        "  _n=$((_n + 1))\n"
        f"  printf '%s\\n' \"$_n\" > {sup_dir}/runs\n"
        "  if [ \"$_n\" = \"1\" ]; then exit 3; fi\n"
        "  sleep 30\n"
        "}\n"
        "sevyn_net_monitor_supervisor\n")
    proc = subprocess.Popen(["sh", sup_script],
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL)
    try:
        deadline = time.time() + 8
        runs = "0"
        while time.time() < deadline:
            p = Path(sup_dir, "runs")
            runs = p.read_text().strip() if p.exists() else "0"
            if runs == "2":
                break
            time.sleep(0.1)
        pidfile = Path(mon_dir, "state-monitor.pid")
        check("supervisor respawns exited monitor",
              runs == "2", f"runs={runs}")
        check("supervisor publishes monitor pidfile",
              pidfile.exists()
              and pidfile.read_text().strip().isdigit(),
              str(pidfile))
        sup_log = Path(sup_dir, "sevyn-net.log").read_text() \
            if Path(sup_dir, "sevyn-net.log").exists() else ""
        check("supervisor logs exit and restart",
              "sevyn-net-monitor exited rc=3" in sup_log, sup_log)
    finally:
        proc.kill()
        proc.wait(timeout=10)

    # udhcpc.script simulation: metric wired 10 / wifi 100,
    # default-route verification logging, and wired-preferred
    # atomic resolv.conf. Paths are rewritten into a sandbox.
    scr_dir = tempfile.mkdtemp(dir=tmp, prefix="udhcpc-")
    scr_net = os.path.join(scr_dir, "net")
    os.makedirs(os.path.join(scr_net, "eth0"))
    os.makedirs(os.path.join(scr_net, "wlan0", "wireless"))
    route_calls = os.path.join(scr_dir, "route-calls.txt")
    Path(route_calls).write_text("")
    scr_busybox = os.path.join(scr_dir, "busybox")
    Path(scr_busybox).write_text(
        "#!/bin/sh\n"
        "cmd=$1; shift\n"
        "case \"$cmd\" in\n"
        "  ifconfig) exit 0;;\n"
        f"  route) echo \"route $*\" >> {route_calls}; "
        "[ \"$1\" = del ] && exit 1; exit 0;;\n"
        "  date) exec date \"$@\";;\n"
        "esac\n"
    )
    os.chmod(scr_busybox, 0o755)
    proc_route = os.path.join(scr_dir, "route")
    resolv = os.path.join(scr_dir, "resolv.conf")
    scr = script
    scr = scr.replace("/bin/busybox", scr_busybox)
    scr = scr.replace("/sys/class/net", scr_net)
    scr = scr.replace("/proc/net/route", proc_route)
    scr = scr.replace("/etc/resolv.conf", resolv)
    scr = scr.replace("/run/udhcpc-", os.path.join(scr_dir, "udhcpc-"))
    scr = scr.replace("/tmp/udhcpc.log",
                      os.path.join(scr_dir, "udhcpc.log"))
    scr_path = os.path.join(scr_dir, "udhcpc.script")
    Path(scr_path).write_text(scr)
    os.chmod(scr_path, 0o755)

    def run_bound(iface, dns):
        env = dict(os.environ)
        env.update({"interface": iface, "ip": "192.168.1.50",
                    "subnet": "255.255.255.0", "router": "192.168.1.1",
                    "dns": dns, "lease": "3600"})
        return subprocess.run(["sh", scr_path, "bound"], env=env,
                              capture_output=True, text=True, timeout=30)

    # Wired lease with a default route present afterwards.
    Path(proc_route).write_text(
        "Iface Destination Gateway Flags RefCnt Use Metric Mask\n"
        "eth0 00000000 0101A8C0 0003 0 0 10 00000000\n")
    Path(resolv).write_text("nameserver 10.0.2.3\n")
    r = run_bound("eth0", "192.168.1.1")
    check("wired bound installs metric 10 default",
          "route add default gw 192.168.1.1 dev eth0 metric 10"
          in Path(route_calls).read_text(),
          Path(route_calls).read_text())
    check("wired bound writes resolv.conf from its DNS",
          Path(resolv).read_text().startswith("nameserver 192.168.1.1"),
          Path(resolv).read_text())
    # Wifi renewal while the wired lease is live: metric 100
    # route, but resolv.conf stays wired's.
    Path(proc_route).write_text(
        "Iface Destination Gateway Flags RefCnt Use Metric Mask\n"
        "eth0 00000000 0101A8C0 0003 0 0 10 00000000\n"
        "wlan0 00000000 0101A8C0 0003 0 0 100 00000000\n")
    r = run_bound("wlan0", "9.9.9.9")
    check("wifi bound installs metric 100 default",
          "route add default gw 192.168.1.1 dev wlan0 metric 100"
          in Path(route_calls).read_text(),
          Path(route_calls).read_text())
    check("wifi bound keeps wired resolv.conf",
          "9.9.9.9" not in Path(resolv).read_text()
          and "192.168.1.1" in Path(resolv).read_text(),
          Path(resolv).read_text())
    # Wifi alone (wired lease gone, no wired default): writes.
    os.unlink(os.path.join(scr_dir, "udhcpc-eth0.lease"))
    Path(proc_route).write_text(
        "Iface Destination Gateway Flags RefCnt Use Metric Mask\n"
        "wlan0 00000000 0101A8C0 0003 0 0 100 00000000\n")
    r = run_bound("wlan0", "9.9.9.9")
    check("wifi alone writes resolv.conf",
          Path(resolv).read_text().startswith("nameserver 9.9.9.9"),
          Path(resolv).read_text())
    # No default route after lease: verification logs it.
    Path(proc_route).write_text(
        "Iface Destination Gateway Flags RefCnt Use Metric Mask\n")
    r = run_bound("eth0", "192.168.1.1")
    scr_log = Path(scr_dir, "udhcpc.log").read_text() \
        if Path(scr_dir, "udhcpc.log").exists() else ""
    check("missing default route after lease is logged",
          "no default route via eth0" in scr_log, scr_log)

    if FAILURES:
        print(f"\n{len(FAILURES)} FAILURES")
        return 1
    print("\nall wired DHCP checks pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
