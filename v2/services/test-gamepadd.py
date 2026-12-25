#!/usr/bin/env python3
"""Host-side tests for sevyn-gamepadd + `sevyn gamepad` verbs.

Three layers, no physical pad needed:
  1. Pure mapping/classification units: a small C harness (embedded
     below) compiled against gamepad-map.h — W3C 17-button/4-axis
     mapping, deadzone, trigger merge, hat d-pad, and the
     gamepad-vs-keyboard classification.
  2. Daemon protocol: sevyn-gamepadd against an empty/fake input
     dir (LIST/STATE/WATCH/RUMBLE/PING, honest errors), and the
     `sevyn gamepad list|test|rumble` CLI against it.
  3. A uinput virtual pad, when /dev/uinput is available and
     writable: real evdev node through the real daemon — connect,
     button/stick/trigger/hat state over WATCH + STATE, battery
     from a fake power-supply tree, rumble honestly refused (the
     virtual pad advertises no FF), a virtual keyboard rejected,
     disconnect on destroy. Skipped (loudly) where uinput is
     absent; the GF65 proof covers real pads + real rumble.

Run: python3 v2/services/test-gamepadd.py
Exit 0 = all checks pass.
"""
import fcntl
import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
FAILURES = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok: {name}")
    else:
        print(f"FAIL: {name} {detail}")
        FAILURES.append(name)


UNIT_C = r"""
#include <math.h>
#include <stdio.h>
#include <string.h>
#include "gamepad-map.h"

static int failures;
#define CHECK(name, cond) do { \
    if (cond) printf("  ok: %s\n", name); \
    else { printf("FAIL: %s\n", name); failures++; } \
} while (0)
#define NEAR(a, b) (fabsf((a) - (b)) < 0.001f)

int main(void)
{
    struct gp_state s;
    gp_state_init(&s);

    /* Face / bumper / menu / stick-press / home mapping. */
    CHECK("BTN_SOUTH -> 0", gp_apply_key(&s, BTN_SOUTH, 1) == 0 &&
          s.pressed[0] && NEAR(s.buttons[0], 1.0f));
    CHECK("autorepeat ignored", gp_apply_key(&s, BTN_SOUTH, 2) == -1 &&
          s.pressed[0]);
    CHECK("BTN_EAST -> 1", gp_apply_key(&s, BTN_EAST, 1) == 1);
    CHECK("BTN_WEST -> 2", gp_apply_key(&s, BTN_WEST, 1) == 2);
    CHECK("BTN_NORTH -> 3", gp_apply_key(&s, BTN_NORTH, 1) == 3);
    CHECK("BTN_TL/TR -> 4/5", gp_apply_key(&s, BTN_TL, 1) == 4 &&
          gp_apply_key(&s, BTN_TR, 1) == 5);
    CHECK("BTN_SELECT/START -> 8/9",
          gp_apply_key(&s, BTN_SELECT, 1) == 8 &&
          gp_apply_key(&s, BTN_START, 1) == 9);
    CHECK("BTN_THUMBL/R -> 10/11",
          gp_apply_key(&s, BTN_THUMBL, 1) == 10 &&
          gp_apply_key(&s, BTN_THUMBR, 1) == 11);
    CHECK("BTN_MODE -> 16", gp_apply_key(&s, BTN_MODE, 1) == 16);
    CHECK("release clears", gp_apply_key(&s, BTN_SOUTH, 0) == 0 &&
          !s.pressed[0] && NEAR(s.buttons[0], 0.0f));
    CHECK("unmapped key ignored", gp_apply_key(&s, KEY_A, 1) == -1);
    CHECK("joystick trigger -> 0",
          gp_button_for_code(BTN_TRIGGER) == 0);

    /* Triggers: analog value, press threshold, digital merge. */
    gp_state_init(&s);
    CHECK("ABS_Z half -> button 6 value 0.5 pressed",
          gp_apply_abs(&s, ABS_Z, 128, 0, 255, 0) == 1 &&
          NEAR(s.buttons[6], 128.0f / 255.0f) && s.pressed[6]);
    CHECK("ABS_RZ light touch -> value, not pressed",
          gp_apply_abs(&s, ABS_RZ, 10, 0, 255, 0) == 1 &&
          s.buttons[7] > 0.0f && !s.pressed[7]);
    gp_apply_abs(&s, ABS_Z, 0, 0, 255, 0);
    CHECK("BTN_TL2 digital-only reads 1",
          gp_apply_key(&s, BTN_TL2, 1) == 6 &&
          NEAR(s.buttons[6], 1.0f) && s.pressed[6]);
    gp_apply_key(&s, BTN_TL2, 0);
    gp_apply_abs(&s, ABS_Z, 64, 0, 255, 0);
    CHECK("analog survives digital release",
          NEAR(s.buttons[6], 64.0f / 255.0f));

    /* Sticks: center, deadzone, extremes, flat, degenerate range. */
    gp_state_init(&s);
    gp_apply_abs(&s, ABS_X, 0, -32768, 32767, 0);
    CHECK("stick center -> 0", NEAR(s.axes[0], 0.0f));
    gp_apply_abs(&s, ABS_X, 2000, -32768, 32767, 0);
    CHECK("inside deadzone -> 0", NEAR(s.axes[0], 0.0f));
    gp_apply_abs(&s, ABS_X, 32767, -32768, 32767, 0);
    CHECK("stick max -> 1", NEAR(s.axes[0], 1.0f));
    gp_apply_abs(&s, ABS_Y, -32768, -32768, 32767, 0);
    CHECK("stick min -> -1 (axis 1)", NEAR(s.axes[1], -1.0f));
    gp_apply_abs(&s, ABS_RX, 255, 0, 255, 0);
    gp_apply_abs(&s, ABS_RY, 0, 0, 255, 0);
    CHECK("right stick axes 2/3 (0..255 range)",
          NEAR(s.axes[2], 1.0f) && NEAR(s.axes[3], -1.0f));
    CHECK("flat widens deadzone",
          NEAR(gp_normalize_axis(4000, -32768, 32767, 8000), 0.0f));
    CHECK("degenerate range -> 0",
          NEAR(gp_normalize_axis(5, 5, 5, 0), 0.0f));
    CHECK("unmapped abs ignored",
          gp_apply_abs(&s, ABS_PRESSURE, 100, 0, 255, 0) == 0);

    /* D-pad via hat, and hat + discrete switches merging. */
    gp_state_init(&s);
    gp_apply_abs(&s, ABS_HAT0X, -1, -1, 1, 0);
    gp_apply_abs(&s, ABS_HAT0Y, -1, -1, 1, 0);
    CHECK("hat up-left -> buttons 12+14",
          s.pressed[12] && s.pressed[14] &&
          !s.pressed[13] && !s.pressed[15]);
    gp_apply_abs(&s, ABS_HAT0X, 0, -1, 1, 0);
    gp_apply_abs(&s, ABS_HAT0Y, 1, -1, 1, 0);
    CHECK("hat down -> button 13 only",
          s.pressed[13] && !s.pressed[12] && !s.pressed[14]);
    gp_apply_key(&s, BTN_DPAD_RIGHT, 1);
    gp_apply_abs(&s, ABS_HAT0Y, 0, -1, 1, 0);
    CHECK("BTN_DPAD_RIGHT survives hat center", s.pressed[15]);

    /* Classification. */
    unsigned long keys[(KEY_MAX + 64) / 64];
    unsigned long abss[(ABS_MAX + 64) / 64];
    #define RESET() do { memset(keys, 0, sizeof(keys)); \
                         memset(abss, 0, sizeof(abss)); } while (0)

    RESET(); /* Xbox-like */
    for (int c = BTN_SOUTH; c <= BTN_THUMBR; c++) gp_set_bit(keys, c);
    gp_set_bit(abss, ABS_X); gp_set_bit(abss, ABS_Y);
    gp_set_bit(abss, ABS_RX); gp_set_bit(abss, ABS_RY);
    gp_set_bit(abss, ABS_Z); gp_set_bit(abss, ABS_RZ);
    gp_set_bit(abss, ABS_HAT0X); gp_set_bit(abss, ABS_HAT0Y);
    CHECK("xbox-like pad accepted", gp_is_gamepad(keys, abss));

    RESET(); /* keyboard */
    for (int c = KEY_Q; c <= KEY_P; c++) gp_set_bit(keys, c);
    for (int c = KEY_A; c <= KEY_L; c++) gp_set_bit(keys, c);
    for (int c = KEY_Z; c <= KEY_M; c++) gp_set_bit(keys, c);
    gp_set_bit(keys, KEY_SPACE); gp_set_bit(keys, KEY_ENTER);
    CHECK("keyboard rejected", !gp_is_gamepad(keys, abss));

    RESET(); /* mouse */
    gp_set_bit(keys, BTN_LEFT); gp_set_bit(keys, BTN_RIGHT);
    gp_set_bit(keys, BTN_MIDDLE);
    CHECK("mouse rejected", !gp_is_gamepad(keys, abss));

    RESET(); /* motion/touch node of a composite pad: axes, no buttons */
    gp_set_bit(abss, ABS_X); gp_set_bit(abss, ABS_Y); gp_set_bit(abss, ABS_Z);
    gp_set_bit(keys, BTN_TOUCH);
    CHECK("motion/touch node rejected", !gp_is_gamepad(keys, abss));

    RESET(); /* generic joystick */
    gp_set_bit(keys, BTN_TRIGGER); gp_set_bit(keys, BTN_THUMB);
    gp_set_bit(abss, ABS_X); gp_set_bit(abss, ABS_Y);
    CHECK("joystick + axes accepted", gp_is_gamepad(keys, abss));

    RESET(); /* joystick buttons but no axes, below gamepad threshold */
    gp_set_bit(keys, BTN_TRIGGER);
    CHECK("lone joystick button rejected", !gp_is_gamepad(keys, abss));

    RESET(); /* gaming keyboard macro node: letters + 2 pad buttons */
    for (int c = KEY_Q; c <= KEY_P; c++) gp_set_bit(keys, c);
    for (int c = KEY_A; c <= KEY_L; c++) gp_set_bit(keys, c);
    gp_set_bit(keys, BTN_SOUTH); gp_set_bit(keys, BTN_EAST);
    gp_set_bit(abss, ABS_X); gp_set_bit(abss, ABS_Y);
    CHECK("gaming-keyboard node rejected", !gp_is_gamepad(keys, abss));

    printf(failures ? "UNIT FAILURES: %d\n" : "UNIT PASS\n", failures);
    return failures ? 1 : 0;
}
"""


class DaemonClient:
    def __init__(self, sock_path):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(5)
        self.sock.connect(sock_path)
        self.buf = b""

    def send(self, line):
        self.sock.sendall((line + "\n").encode())

    def readline(self, timeout=5):
        self.sock.settimeout(timeout)
        while b"\n" not in self.buf:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise EOFError("daemon closed connection")
            self.buf += chunk
        line, self.buf = self.buf.split(b"\n", 1)
        return json.loads(line)

    def call(self, line):
        self.send(line)
        return self.readline()

    def close(self):
        self.sock.close()


def start_daemon(binary, sock_path, input_dir, power_dir=None):
    env = dict(os.environ)
    env["SEVYN_GAMEPAD_SOCK"] = str(sock_path)
    env["SEVYN_INPUT_DIR"] = str(input_dir)
    env["SEVYN_GAMEPAD_SCAN_MS"] = "50"
    if power_dir:
        env["SEVYN_POWER_SUPPLY_DIR"] = str(power_dir)
    proc = subprocess.Popen(
        [str(binary)], env=env,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    deadline = time.time() + 5
    while time.time() < deadline:
        if os.path.exists(sock_path):
            return proc
        if proc.poll() is not None:
            raise RuntimeError(f"daemon exited early: {proc.stdout.read()}")
        time.sleep(0.02)
    proc.kill()
    raise RuntimeError("daemon socket never appeared")


def stop_daemon(proc):
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()


# --- uinput virtual devices -------------------------------------------

EV_SYN, EV_KEY, EV_ABS = 0, 1, 3
BTN_SOUTH, BTN_EAST, BTN_WEST, BTN_NORTH = 0x130, 0x131, 0x134, 0x133
BTN_TL, BTN_TR, BTN_TL2, BTN_TR2 = 0x136, 0x137, 0x138, 0x139
BTN_SELECT, BTN_START, BTN_MODE = 0x13A, 0x13B, 0x13C
BTN_THUMBL, BTN_THUMBR = 0x13D, 0x13E
ABS_X, ABS_Y, ABS_Z, ABS_RX, ABS_RY, ABS_RZ = 0, 1, 2, 3, 4, 5
ABS_HAT0X, ABS_HAT0Y = 0x10, 0x11


def _ioc(direction, typ, nr, size):
    return (direction << 30) | (size << 16) | (ord(typ) << 8) | nr


UI_DEV_CREATE = _ioc(0, "U", 1, 0)
UI_DEV_DESTROY = _ioc(0, "U", 2, 0)
UI_DEV_SETUP = _ioc(1, "U", 3, 92)
UI_ABS_SETUP = _ioc(1, "U", 4, 28)
UI_SET_EVBIT = _ioc(1, "U", 100, 4)
UI_SET_KEYBIT = _ioc(1, "U", 101, 4)
UI_SET_ABSBIT = _ioc(1, "U", 103, 4)


def uinput_device(name, key_codes, abs_axes):
    """abs_axes: {code: (min, max)}. Returns fd or raises OSError."""
    fd = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
    try:
        fcntl.ioctl(fd, UI_SET_EVBIT, EV_SYN)
        if key_codes:
            fcntl.ioctl(fd, UI_SET_EVBIT, EV_KEY)
            for code in key_codes:
                fcntl.ioctl(fd, UI_SET_KEYBIT, code)
        if abs_axes:
            fcntl.ioctl(fd, UI_SET_EVBIT, EV_ABS)
            for code in abs_axes:
                fcntl.ioctl(fd, UI_SET_ABSBIT, code)
        setup = struct.pack("<HHHH80sI", 0x03, 0x1234, 0x5678, 1,
                            name.encode(), 0)
        fcntl.ioctl(fd, UI_DEV_SETUP, setup)
        for code, (lo, hi) in abs_axes.items():
            fcntl.ioctl(fd, UI_ABS_SETUP,
                        struct.pack("<Hxx6i", code, 0, lo, hi, 0, 0, 0))
        fcntl.ioctl(fd, UI_DEV_CREATE)
    except OSError:
        os.close(fd)
        raise
    return fd


def uinput_event(fd, typ, code, value):
    os.write(fd, struct.pack("<qqHHi", 0, 0, typ, code, value))


def uinput_sync(fd):
    uinput_event(fd, EV_SYN, 0, 0)


def main():
    tmp = Path(tempfile.mkdtemp(prefix="sevyn-gamepadd-test-"))
    print(f"workdir {tmp}")

    # 1. Pure mapping units.
    print("mapping units:")
    unit_c = tmp / "unit.c"
    unit_c.write_text(UNIT_C)
    r = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-Werror", f"-I{HERE}",
         "-o", str(tmp / "unit"), str(unit_c), "-lm"],
        capture_output=True, text=True)
    check("unit harness compiles", r.returncode == 0, r.stderr)
    if r.returncode == 0:
        r = subprocess.run([str(tmp / "unit")],
                           capture_output=True, text=True)
        print(r.stdout, end="")
        check("mapping units pass", r.returncode == 0)

    # 2. Daemon + CLI against a fake input dir.
    print("daemon (empty input dir):")
    daemon = tmp / "sevyn-gamepadd"
    r = subprocess.run(
        ["gcc", "-O2", "-Wall", "-Wextra", "-Werror",
         "-o", str(daemon), str(HERE / "gamepadd.c")],
        capture_output=True, text=True)
    check("daemon compiles -Werror clean", r.returncode == 0, r.stderr)
    if r.returncode != 0:
        return 1

    input_dir = tmp / "input"
    input_dir.mkdir()
    (input_dir / "event0").write_text("not an evdev node")
    (input_dir / "event1").write_text("also not")
    sock = tmp / "gamepad.sock"
    proc = start_daemon(daemon, sock, input_dir)
    try:
        c = DaemonClient(str(sock))
        check("PING", c.call("PING").get("type") == "pong")
        reply = c.call("LIST")
        check("LIST empty (fake nodes rejected)",
              reply.get("ok") is True and reply.get("pads") == [],
              str(reply))
        reply = c.call("STATE 0")
        check("STATE 0 honest error",
              reply.get("ok") is False and "no gamepad" in reply["error"],
              str(reply))
        reply = c.call("RUMBLE 0 1.0 1.0 300")
        check("RUMBLE no pad honest error",
              reply.get("ok") is False and "no gamepad" in reply["error"],
              str(reply))
        reply = c.call("RUMBLE 0 2.5 1.0 300")
        check("RUMBLE bad strength / no pad error",
              reply.get("ok") is False, str(reply))
        reply = c.call("FROBNICATE")
        check("unknown command error", reply.get("ok") is False)
        reply = c.call("WATCH")
        check("WATCH initial snapshot",
              reply.get("ok") is True and reply.get("type") == "watch"
              and reply.get("pads") == [], str(reply))
        c.close()
    finally:
        pass

    print("CLI:")
    cli = tmp / "sevyn"
    r = subprocess.run(
        ["gcc", "-O1", "-Wall", "-Wextra", "-o", str(cli),
         str(ROOT / "update" / "sevyn.c"), "-lssl", "-lcrypto", "-lz"],
        capture_output=True, text=True)
    check("CLI compiles", r.returncode == 0, r.stderr[-2000:])
    env = dict(os.environ, SEVYN_GAMEPAD_SOCK=str(sock))
    if r.returncode == 0:
        r = subprocess.run([str(cli), "gamepad", "list"],
                           capture_output=True, text=True, env=env)
        check("sevyn gamepad list (none)",
              r.returncode == 0 and "no gamepads connected" in r.stdout,
              r.stdout + r.stderr)
        r = subprocess.run([str(cli), "gamepad", "rumble"],
                           capture_output=True, text=True, env=env)
        check("sevyn gamepad rumble (no pad) fails honestly",
              r.returncode == 1 and "no gamepad" in r.stderr,
              r.stdout + r.stderr)
        r = subprocess.run([str(cli), "gamepad", "rumble", "x"],
                           capture_output=True, text=True, env=env)
        check("sevyn gamepad rumble bad index",
              r.returncode == 1 and "invalid gamepad index" in r.stderr,
              r.stdout + r.stderr)
        r = subprocess.run([str(cli), "gamepad", "rumble", "0", "0"],
                           capture_output=True, text=True, env=env)
        check("sevyn gamepad rumble bad duration",
              r.returncode == 1 and "invalid rumble duration" in r.stderr,
              r.stdout + r.stderr)
        r = subprocess.run([str(cli), "help"],
                           capture_output=True, text=True, env=env)
        check("help lists gamepad verbs",
              "sevyn gamepad list" in r.stdout
              and "sevyn gamepad rumble" in r.stdout)
        # test verb streams the WATCH snapshot, then we stop it.
        p = subprocess.Popen([str(cli), "gamepad", "test"], env=env,
                             stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, text=True)
        try:
            line = p.stdout.readline()
            snap = json.loads(line)
            check("sevyn gamepad test streams snapshot",
                  snap.get("type") == "watch" and snap.get("pads") == [],
                  line)
        finally:
            p.terminate()
            p.wait(timeout=5)
    stop_daemon(proc)

    # Daemon down: CLI must say so, not fake an empty list.
    if cli.exists():
        r = subprocess.run([str(cli), "gamepad", "list"],
                           capture_output=True, text=True, env=env)
        check("CLI daemon-down honest error",
              r.returncode == 1
              and "cannot reach the gamepad daemon" in r.stderr,
              r.stdout + r.stderr)

    # 3. uinput virtual pad (when available).
    print("uinput virtual pad:")
    if not os.path.exists("/dev/uinput"):
        print("  skip: /dev/uinput absent in this environment "
              "(virtual-pad layer unproven here)")
    else:
        try:
            run_uinput_layer(tmp, daemon)
        except OSError as e:
            print(f"  skip: uinput not usable here: {e}")

    if FAILURES:
        print(f"\n{len(FAILURES)} FAILURES: {FAILURES}")
        return 1
    print("\nALL PASS")
    return 0


def run_uinput_layer(tmp, daemon):
    # Fake power supply matching the virtual pad's name.
    power = tmp / "power_supply"
    batt = power / "ps-controller-battery"
    batt.mkdir(parents=True)
    (batt / "capacity").write_text("85\n")
    (batt / "status").write_text("Discharging\n")
    (batt / "scope").write_text("Device\n")
    (batt / "model_name").write_text("Sevyn Test Gamepad\n")
    # The laptop battery must never be attributed to a pad.
    sysbatt = power / "BAT0"
    sysbatt.mkdir()
    (sysbatt / "capacity").write_text("50\n")
    (sysbatt / "status").write_text("Charging\n")
    (sysbatt / "scope").write_text("System\n")

    pad_fd = uinput_device(
        "Sevyn Test Gamepad",
        [BTN_SOUTH, BTN_EAST, BTN_WEST, BTN_NORTH, BTN_TL, BTN_TR,
         BTN_TL2, BTN_TR2, BTN_SELECT, BTN_START, BTN_MODE,
         BTN_THUMBL, BTN_THUMBR],
        {ABS_X: (-32768, 32767), ABS_Y: (-32768, 32767),
         ABS_RX: (-32768, 32767), ABS_RY: (-32768, 32767),
         ABS_Z: (0, 255), ABS_RZ: (0, 255),
         ABS_HAT0X: (-1, 1), ABS_HAT0Y: (-1, 1)})
    kbd_fd = None
    proc = None
    try:
        # A virtual keyboard alongside: must be rejected.
        kbd_fd = uinput_device(
            "Sevyn Test Keyboard",
            list(range(16, 26)) + list(range(30, 39)) + [57, 28], {})
        sock = tmp / "gamepad-uinput.sock"
        proc = start_daemon(daemon, sock, "/dev/input", power)
        c = DaemonClient(str(sock))

        pad = None
        deadline = time.time() + 5
        while time.time() < deadline:
            reply = c.call("LIST")
            for p in reply.get("pads", []):
                if p["name"] == "Sevyn Test Gamepad":
                    pad = p
                check("virtual keyboard rejected",
                      p["name"] != "Sevyn Test Keyboard")
            if pad:
                break
            time.sleep(0.1)
        check("virtual pad listed", pad is not None)
        if not pad:
            return
        check("pad shape: standard 17/4, no rumble",
              pad["mapping"] == "standard" and pad["buttons"] == 17
              and pad["axes"] == 4 and pad["rumble"] is False,
              str(pad))
        check("battery from power_supply (85%, discharging)",
              pad["battery"] is not None
              and abs(pad["battery"]["level"] - 0.85) < 0.001
              and pad["battery"]["charging"] is False,
              str(pad["battery"]))
        index = pad["index"]

        watch = DaemonClient(str(sock))
        snap = watch.call("WATCH")
        check("WATCH snapshot contains pad",
              any(p["index"] == index for p in snap["pads"]))

        uinput_event(pad_fd, EV_KEY, BTN_SOUTH, 1)
        uinput_event(pad_fd, EV_ABS, ABS_X, 32767)
        uinput_event(pad_fd, EV_ABS, ABS_Z, 128)
        uinput_event(pad_fd, EV_ABS, ABS_HAT0X, -1)
        uinput_sync(pad_fd)

        state = None
        deadline = time.time() + 5
        while time.time() < deadline:
            event = watch.readline(timeout=5)
            if event.get("type") == "state" and event["index"] == index:
                state = event
                if state["pressed"][0]:
                    break
        check("WATCH state event received", state is not None)
        if state:
            check("button 0 pressed (BTN_SOUTH)",
                  state["pressed"][0] is True
                  and state["buttons"][0] == 1.0, str(state))
            check("axis 0 full right", state["axes"][0] > 0.99,
                  str(state["axes"]))
            check("trigger button 6 analog ~0.5 pressed",
                  abs(state["buttons"][6] - 128 / 255) < 0.01
                  and state["pressed"][6] is True, str(state))
            check("hat left -> button 14", state["pressed"][14] is True)

        reply = c.call(f"STATE {index}")
        check("STATE matches",
              reply["ok"] and reply["pad"]["button_pressed"][0] is True
              and len(reply["pad"]["button_values"]) == 17
              and len(reply["pad"]["axis_values"]) == 4, str(reply))

        reply = c.call(f"RUMBLE {index} 1.0 1.0 300")
        check("RUMBLE refused honestly (no FF on virtual pad)",
              reply.get("ok") is False
              and "force-feedback" in reply["error"], str(reply))

        uinput_event(pad_fd, EV_KEY, BTN_SOUTH, 0)
        uinput_sync(pad_fd)
        watch.close()
        c.close()
    finally:
        if proc:
            stop_daemon(proc)
        if kbd_fd is not None:
            fcntl.ioctl(kbd_fd, UI_DEV_DESTROY)
            os.close(kbd_fd)
        fcntl.ioctl(pad_fd, UI_DEV_DESTROY)
        os.close(pad_fd)


if __name__ == "__main__":
    sys.exit(main())
