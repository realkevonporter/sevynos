#!/usr/bin/env python3
"""Host-side tests for the `sevyn bt` verbs (v2/update/sevyn.c).

Builds the CLI with the host gcc, then drives it against a MOCK
bluetoothctl (a Python script speaking BlueZ 5.72's output shapes:
show / devices [Paired|Connected] / info / power / scan / connect /
disconnect / remove, plus the interactive pairing session with a
passkey "(yes/no)" prompt), a FAKE audiod socket (records ROUTE
lines, answers {ok:true}), and a FAKE statusd socket (records SET
lines). No Bluetooth hardware, no dbus — the GF65 proof covers the
real adapter end to end.

The mock keeps its state in a JSON file (MOCK_BT_STATE) so power /
paired / connected transitions persist across CLI invocations the
way bluetoothd's would.

Run: python3 v2/update/test-bluetooth.py
Exit 0 = all checks pass.
"""
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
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


MOCK_BLUETOOTHCTL = r"""#!/usr/bin/env python3
import json, os, sys

STATE_PATH = os.environ["MOCK_BT_STATE"]

def load():
    with open(STATE_PATH) as f:
        return json.load(f)

def save(st):
    with open(STATE_PATH, "w") as f:
        json.dump(st, f)

SPEAKER = "AA:BB:CC:DD:EE:01"
KEYBOARD = "AA:BB:CC:DD:EE:02"

def show(st):
    print("Controller 00:11:22:33:44:55 (public)")
    print("\tName: SevynOS")
    print("\tAlias: SevynOS")
    print("\tPowered: " + ("yes" if st["power"] else "no"))
    print("\tDiscoverable: no")
    print("\tPairable: yes")
    print("\tDiscovering: no")

def devices(st, which):
    for addr, name in [(SPEAKER, "Living Room Speaker"),
                       (KEYBOARD, "Magic Keyboard")]:
        if which == "Paired" and addr not in st["paired"]:
            continue
        if which == "Connected" and addr not in st["connected"]:
            continue
        print(f"Device {addr} {name}")

def info(st, addr):
    print(f"Device {addr} (public)")
    print("\tName: " + ("Living Room Speaker" if addr == SPEAKER else "Magic Keyboard"))
    print("\tPaired: " + ("yes" if addr in st["paired"] else "no"))
    print("\tConnected: " + ("yes" if addr in st["connected"] else "no"))
    if addr == SPEAKER:
        print("\tUUID: Audio Sink                (0000110b-0000-1000-8000-00805f9b34fb)")
    else:
        print("\tUUID: Human Interface Device    (00001124-0000-1000-8000-00805f9b34fb)")

def main():
    args = sys.argv[1:]
    st = load()
    if not st.get("controller", True):
        print("No default controller available", file=sys.stderr)
        return 1
    if args and args[0] == "--agent=KeyboardDisplay":
        # Interactive pairing session: read commands, prompt on pair.
        print("[bluetooth]#", flush=True)
        for line in sys.stdin:
            cmd = line.strip()
            if cmd.startswith("agent ") or cmd == "default-agent":
                print("Agent registered", flush=True)
                print("Default agent request successful", flush=True)
            elif cmd.startswith("pair "):
                addr = cmd.split()[1]
                print(f"[agent] Confirm passkey 123456 (yes/no): ", end="", flush=True)
                answer = sys.stdin.readline().strip()
                if answer == "yes":
                    if addr not in st["paired"]:
                        st["paired"].append(addr)
                    save(st)
                    print("Pairing successful", flush=True)
                else:
                    print("Failed to pair: org.bluez.Error.AuthenticationCanceled", flush=True)
            elif cmd.startswith("trust "):
                print("Changing trust succeeded", flush=True)
            elif cmd.startswith("connect "):
                addr = cmd.split()[1]
                if addr not in st["connected"]:
                    st["connected"].append(addr)
                save(st)
                print("Connection successful", flush=True)
            elif cmd == "quit":
                return 0
            print("[bluetooth]#", flush=True)
        return 0
    if args[:1] == ["--timeout"]:
        args = args[2:]
    if not args:
        return 1
    verb = args[0]
    if verb == "show":
        show(st)
    elif verb == "devices":
        devices(st, args[1] if len(args) > 1 else None)
    elif verb == "info":
        info(st, args[1])
    elif verb == "power":
        st["power"] = args[1] == "on"
        if not st["power"]:
            st["connected"] = []
        save(st)
        print("Changing power " + args[1] + " succeeded")
    elif verb == "scan":
        print("Discovery started")
        print(f"[NEW] Device {SPEAKER} Living Room Speaker")
        print(f"[NEW] Device {KEYBOARD} Magic Keyboard")
    elif verb == "connect":
        addr = args[1]
        if addr not in st["paired"]:
            print("Failed to connect: org.bluez.Error.Failed")
            return 1
        if addr not in st["connected"]:
            st["connected"].append(addr)
        save(st)
        print("Attempting to connect to " + addr)
        print("Connection successful")
    elif verb == "disconnect":
        if len(args) > 1:
            addr = args[1]
            if addr in st["connected"]:
                st["connected"].remove(addr)
            save(st)
            print("Attempting to disconnect from " + addr)
            print("Successful disconnected")
        else:
            st["connected"] = []
            save(st)
            print("Successful disconnected")
    elif verb == "remove":
        addr = args[1]
        st["paired"] = [a for a in st["paired"] if a != addr]
        st["connected"] = [a for a in st["connected"] if a != addr]
        save(st)
        print("Device has been removed")
    else:
        return 1
    return 0

sys.exit(main())
"""

SPEAKER = "AA:BB:CC:DD:EE:01"
KEYBOARD = "AA:BB:CC:DD:EE:02"


class FakeDaemon(threading.Thread):
    """Unix-socket fake: records lines, answers {ok:true} JSON."""

    def __init__(self, path):
        super().__init__(daemon=True)
        self.path = path
        self.lines = []
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.bind(path)
        self.sock.listen(8)

    def run(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            with conn:
                buf = b""
                while True:
                    chunk = conn.recv(4096)
                    if not chunk:
                        break
                    buf += chunk
                    while b"\n" in buf:
                        line, buf = buf.split(b"\n", 1)
                        self.lines.append(line.decode())
                        try:
                            conn.sendall(b'{"ok":true}\n')
                        except BrokenPipeError:
                            pass  # fire-and-close announce (statusd SET)


def main():
    tmp = tempfile.mkdtemp(prefix="sevyn-bt-test-")
    binary = os.path.join(tmp, "sevyn")
    subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-o", binary, str(SEVYN_C),
         "-lssl", "-lcrypto", "-lz"],
        check=True,
    )
    mock = os.path.join(tmp, "bluetoothctl")
    Path(mock).write_text(MOCK_BLUETOOTHCTL)
    os.chmod(mock, 0o755)
    state_path = os.path.join(tmp, "bt-state.json")

    def set_state(**kw):
        st = {"controller": True, "power": True, "paired": [], "connected": []}
        st.update(kw)
        Path(state_path).write_text(json.dumps(st))
        return st

    def get_state():
        return json.loads(Path(state_path).read_text())

    audiod = FakeDaemon(os.path.join(tmp, "audio.sock"))
    audiod.start()
    statusd = FakeDaemon(os.path.join(tmp, "status.sock"))
    statusd.start()

    env = dict(os.environ)
    env.update({
        "SEVYN_BLUETOOTHCTL": mock,
        "MOCK_BT_STATE": state_path,
        "SEVYN_AUDIO_SOCK": audiod.path,
        "SEVYN_STATUS_SOCK": statusd.path,
        "SEVYN_BT_TIMEOUT_MS": "5000",
        "SEVYN_BT_ALLOW_PAIRING": os.path.join(tmp, "allow-pairing"),
    })

    def bt(*args):
        r = subprocess.run([binary, "bt", *args], env=env,
                           capture_output=True, text=True, timeout=30)
        return r.returncode, r.stdout, r.stderr

    # No controller: clean no-hardware state, exit 1 (the wifi rule).
    set_state(controller=False)
    rc, out, _ = bt("status")
    check("no controller: status exits 1", rc == 1, f"rc={rc} out={out!r}")
    check("no controller: available: no", "available: no" in out, out)

    # Status with a powered controller.
    set_state()
    rc, out, _ = bt("status")
    check("status ok", rc == 0, f"rc={rc} out={out!r}")
    check("status power on", "power: on" in out, out)
    check("status address", "address: 00:11:22:33:44:55" in out, out)
    check("status announces to statusd",
          "SET bluetooth on" in statusd.lines, str(statusd.lines))

    # List before pairing: both known, none paired/connected.
    rc, out, _ = bt("list")
    check("list ok", rc == 0 and "count: 2" in out, out)
    check("list speaker unpaired",
          f"device {SPEAKER} paired=no connected=no name=Living Room Speaker" in out, out)

    # Scan returns the device list.
    rc, out, _ = bt("scan", "2")
    check("scan ok + lists devices", rc == 0 and SPEAKER in out, out)

    # Pair the speaker: passkey auto-confirmed, trust+connect, A2DP route.
    rc, out, err = bt("pair", SPEAKER)
    check("pair ok", rc == 0, f"rc={rc} out={out!r} err={err!r}")
    check("pair echoes passkey prompt", "123456" in out, out)
    check("pair reports connected", f"connected: {SPEAKER}" in out, out)
    check("pair routes audio to bluetooth", "audio: bluetooth" in out, out)
    check("audiod got ROUTE bluetooth",
          f"ROUTE bluetooth {SPEAKER}" in audiod.lines, str(audiod.lines))
    check("speaker paired in state", SPEAKER in get_state()["paired"])

    # List now shows paired+connected.
    rc, out, _ = bt("list")
    check("list speaker paired+connected",
          f"device {SPEAKER} paired=yes connected=yes" in out, out)

    # Disconnect routes audio back to default.
    rc, out, _ = bt("disconnect", SPEAKER)
    check("disconnect ok", rc == 0 and "audio: default" in out, out)
    check("audiod got ROUTE default", "ROUTE default" in audiod.lines,
          str(audiod.lines))

    # Connect a non-audio device: no A2DP route.
    set_state(paired=[KEYBOARD])
    audiod.lines.clear()
    rc, out, _ = bt("connect", KEYBOARD)
    check("connect keyboard ok", rc == 0, f"rc={rc} out={out!r}")
    check("keyboard keeps default audio", "audio: default" in out, out)
    check("no ROUTE bluetooth for keyboard",
          not any(l.startswith("ROUTE bluetooth") for l in audiod.lines),
          str(audiod.lines))

    # Connect unpaired fails cleanly.
    set_state()
    rc, out, err = bt("connect", SPEAKER)
    check("connect unpaired fails", rc == 1, f"rc={rc} out={out!r}")

    # Power off/on round-trip + statusd announce + scan refuses when off.
    set_state()
    rc, out, _ = bt("power", "off")
    check("power off ok", rc == 0 and "power: off" in out, out)
    for _ in range(50):  # announce is fire-and-close; let it land
        if "SET bluetooth off" in statusd.lines:
            break
        threading.Event().wait(0.02)
    check("statusd told off", "SET bluetooth off" in statusd.lines,
          str(statusd.lines))
    rc, out, err = bt("scan")
    check("scan while off fails", rc == 1, f"rc={rc} out={out!r}")
    rc, out, _ = bt("power", "on")
    check("power on ok", rc == 0 and "power: on" in out, out)
    rc, _, _ = bt("power", "sideways")
    check("power bogus is usage", rc == 1, f"rc={rc}")

    # Forget removes the bond.
    set_state(paired=[SPEAKER], connected=[SPEAKER])
    rc, out, _ = bt("forget", SPEAKER)
    check("forget ok", rc == 0 and f"forgot: {SPEAKER}" in out, out)
    check("bond removed", SPEAKER not in get_state()["paired"])

    # Bad address rejected before bluetoothctl runs.
    rc, _, err = bt("pair", "not-an-address")
    check("pair bad address rejected", rc == 1 and "not a Bluetooth address" in err, err)

    # Agent: without the allow marker an incoming request is rejected;
    # with it, confirmed. Drive the agent process directly: the mock
    # only prompts on `pair`, so use a tiny scripted session instead —
    # start agent, then pair from a second CLI invocation is the
    # user-initiated path (covered above). Here we assert the agent
    # starts, registers, and stays up.
    set_state()
    proc = subprocess.Popen([binary, "bt", "agent"], env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True)
    try:
        line = proc.stdout.readline()
        check("agent announces ready", "bluetooth agent ready" in line, line)
        check("agent stays running", proc.poll() is None)
    finally:
        proc.terminate()
        proc.wait(timeout=5)

    if FAILURES:
        print(f"\n{len(FAILURES)} FAILURES: {FAILURES}")
        return 1
    print("\nall bluetooth CLI checks pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
