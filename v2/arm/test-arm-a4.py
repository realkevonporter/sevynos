#!/usr/bin/env python3
"""ARM A4 tests: telephony backend honesty, 6T boot image v2
build/verify, multi-arch feed refusal, harmony audit."""
import importlib.util, json, os, subprocess, sys, tempfile
HERE = os.path.dirname(os.path.abspath(__file__))
def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m
tel = load("tel", os.path.join(HERE, "telephony-backend.py"))
boot = load("boot", os.path.join(HERE, "oneplus6t/build-boot-image.py"))
feed = load("feed", os.path.join(HERE, "multi-arch-feed.py"))
n = 0
def ok(c, msg):
    global n; assert c, msg; n += 1

# Telephony: no mmcli in sandbox PATH-less runner -> honest no-modem.
class R:  # fake mmcli runner
    def __init__(self, out, rc=0): self.stdout, self.stderr, self.returncode = out, "", rc
import shutil
orig = shutil.which
shutil.which = lambda x: None
try:
    s = tel.status()
    ok(not s["ok"] and s["code"] == "no-modem" and s["volteAudio"] == "unproven", f"no-modem {s}")
    ok(tel.verb("send", "555", "hi")["code"] == "no-modem", "send refuses without modem")
finally:
    shutil.which = orig
# Fake modem present: status parses signal/operator/sim.
shutil.which = lambda x: "/usr/bin/mmcli"
def fake_runner(argv, capture_output, text, timeout):
    if "-L" in argv: return R(json.dumps({"modem-list": ["/org/freedesktop/ModemManager1/Modem/0"]}))
    return R(json.dumps({"modem": {"generic": {"state": "connected", "sim": "/sim/0",
        "signal-quality": {"value": "72"}}, "3gpp": {"operator-name": "Carrier"}}}))
try:
    s = tel.status(runner=fake_runner)
    ok(s["ok"] and s["signal"] == "72" and s["operator"] == "Carrier" and s["sim"], f"status {s}")
    ok(tel.verb("answer", runner=fake_runner)["code"] == "no-active-call", "answer honest")
finally:
    shutil.which = orig

# Boot image v2: build + verify, DTB magic enforced, tamper refused.
k, r_, d = boot.synthetic()
img = boot.build(k, r_, d)
v = boot.verify(img)
ok(v["ok"] and v["headerVersion"] == 2 and v["dtbBytes"] == len(d), f"verify {v}")
ok("sevyn.shell=phone" in v["cmdline"] and not v["hardwareProven"], "cmdline + honest label")
try:
    boot.build(k, r_, b"not-a-dtb"); ok(False, "bad dtb accepted")
except ValueError:
    ok(True, "bad dtb refused")
ok(not boot.verify(b"ANDROID!" + b"\x00" * 2000)["ok"], "tampered header refused")
with tempfile.TemporaryDirectory() as td:
    out = os.path.join(td, "boot.img")
    r = subprocess.run([sys.executable, os.path.join(HERE, "oneplus6t/build-boot-image.py"),
                        "--out", out], capture_output=True, text=True)
    ok(r.returncode == 0 and json.loads(r.stdout)["ok"], "CLI synthetic build")
    r = subprocess.run([sys.executable, os.path.join(HERE, "oneplus6t/build-boot-image.py"),
                        "--verify", out], capture_output=True, text=True)
    ok(r.returncode == 0, "CLI verify")

# Multi-arch feeds.
base = {"version": "abc", "channel": "nightly", "artifacts": []}
for arch in feed.ARCHES:
    f = feed.feed_for_arch(base, arch)
    ok(f["arch"] == arch and feed.check_feed(f, arch)[0], f"{arch} feed matches")
    other = "aarch64" if arch == "x86_64" else "x86_64"
    ok(not feed.check_feed(f, other)[0], f"{arch} feed refused on {other}")
ok(feed.check_feed(base, "x86_64")[0], "legacy feed ok on x86")
ok(not feed.check_feed(base, "aarch64")[0], "legacy feed refused on arm")

# Harmony audit passes on this tree.
r = subprocess.run([sys.executable, os.path.join(HERE, "harmony-audit.py")],
                   capture_output=True, text=True)
ok(r.returncode == 0, "harmony: " + r.stdout + r.stderr)
print(f"{n} arm-a4 checks passed")
