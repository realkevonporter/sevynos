"""Minimal RFB (VNC) client for the SevynOS ARM emulator.

QEMU runs headless with ``-display vnc=unix:<sock>``; this client
speaks just enough RFB 3.8 to pull the guest framebuffer (Raw
encoding only — honest and simple at TCG frame rates) and to send
pointer/key events back. No third-party deps: stdlib socket/struct.

Security types: QEMU's unix-socket VNC with no password offers
security type None (1). We refuse anything else loudly rather than
pretending to support VNC auth we do not implement.
"""
import socket
import struct
import time


class RfbError(Exception):
    pass


def _recv_exact(sock, n):
    buf = b""
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise RfbError("RFB connection closed by QEMU")
        buf += chunk
    return buf


class RfbClient:
    """One connection to a QEMU VNC unix socket."""

    def __init__(self, sock_path, timeout=30.0):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(timeout)
        self.sock.connect(sock_path)
        self.width = 0
        self.height = 0
        self.name = ""
        self._handshake()

    def _handshake(self):
        version = _recv_exact(self.sock, 12)
        if not version.startswith(b"RFB "):
            raise RfbError(f"not an RFB server: {version!r}")
        # We speak 3.8 regardless of the server's minor version;
        # QEMU accepts this (RFB spec: client picks <= server).
        self.sock.sendall(b"RFB 003.008\n")
        ntypes = _recv_exact(self.sock, 1)[0]
        if ntypes == 0:
            rlen = struct.unpack(">I", _recv_exact(self.sock, 4))[0]
            reason = _recv_exact(self.sock, rlen).decode("utf-8", "replace")
            raise RfbError(f"RFB server refused connection: {reason}")
        types = _recv_exact(self.sock, ntypes)
        if 1 not in types:
            raise RfbError(
                f"RFB server offers security types {list(types)}; "
                "only None (1) is supported (QEMU unix VNC, no password)")
        self.sock.sendall(bytes([1]))
        result = struct.unpack(">I", _recv_exact(self.sock, 4))[0]
        if result != 0:
            rlen = struct.unpack(">I", _recv_exact(self.sock, 4))[0]
            reason = _recv_exact(self.sock, rlen).decode("utf-8", "replace")
            raise RfbError(f"RFB security handshake failed: {reason}")
        # ClientInit: shared=1 (do not kick other viewers).
        self.sock.sendall(bytes([1]))
        init = _recv_exact(self.sock, 24)
        self.width, self.height = struct.unpack(">HH", init[0:4])
        # Server pixel format is at init[4:20]; we override it below
        # with a known 32bpp format so Raw rects are predictable.
        name_len = struct.unpack(">I", init[20:24])[0]
        self.name = _recv_exact(self.sock, name_len).decode("utf-8", "replace")
        self._set_pixel_format()
        self._set_encodings()

    def _set_pixel_format(self):
        # 32bpp, depth 24, little-endian, true-colour, RGB shifts
        # 16/8/0 with max 255 each => bytes on the wire are B,G,R,X.
        fmt = struct.pack(">BBBBHHHBBB3x", 32, 24, 0, 1,
                          255, 255, 255, 16, 8, 0)
        self.sock.sendall(bytes([0]) + b"\x00\x00\x00" + fmt)

    def _set_encodings(self):
        # Raw (0) only. QEMU also offers CopyRect etc.; Raw is the
        # honest baseline and enough for a phone-size frame.
        self.sock.sendall(struct.pack(">BBHi", 2, 0, 1, 0))

    def request_frame(self):
        """Ask for a full (non-incremental) frame; return (w,h,BGRA bytes)."""
        self.sock.sendall(struct.pack(">BBHHHH", 3, 0, 0, 0,
                                      self.width, self.height))
        frame = bytearray(self.width * self.height * 4)
        while True:
            msg = _recv_exact(self.sock, 1)[0]
            if msg == 0:  # FramebufferUpdate
                _recv_exact(self.sock, 1)  # padding
                nrects = struct.unpack(">H", _recv_exact(self.sock, 2))[0]
                for _ in range(nrects):
                    x, y, w, h, enc = struct.unpack(
                        ">HHHHi", _recv_exact(self.sock, 12))
                    if enc != 0:
                        raise RfbError(f"unsupported RFB encoding {enc}")
                    pixels = _recv_exact(self.sock, w * h * 4)
                    for row in range(h):
                        dst = ((y + row) * self.width + x) * 4
                        src = row * w * 4
                        frame[dst:dst + w * 4] = pixels[src:src + w * 4]
                return self.width, self.height, bytes(frame)
            elif msg == 1:  # SetColourMapEntries — skip
                _recv_exact(self.sock, 1)
                first, count = struct.unpack(">HH", _recv_exact(self.sock, 4))
                _recv_exact(self.sock, count * 6)
            elif msg == 2:  # Bell
                continue
            elif msg == 3:  # ServerCutText
                _recv_exact(self.sock, 3)
                length = struct.unpack(">I", _recv_exact(self.sock, 4))[0]
                _recv_exact(self.sock, length)
            else:
                raise RfbError(f"unknown RFB server message {msg}")

    def pointer(self, x, y, buttons=0):
        self.sock.sendall(struct.pack(">BBHH", 5, buttons & 0xFF,
                                      max(0, min(x, self.width - 1)),
                                      max(0, min(y, self.height - 1))))

    def key(self, keysym, down=True):
        self.sock.sendall(struct.pack(">BBHI", 4, 1 if down else 0, 0, keysym))

    def tap(self, x, y):
        # Move, press, HOLD, release. An instant down/up pair is
        # lost by the TCG guest's input polling under load — pad
        # digits dropped in masked proof (2026-12-23), which is
        # exactly what a user tapping the frame would hit.
        self.pointer(x, y, buttons=0)
        self.pointer(x, y, buttons=1)
        time.sleep(0.3)
        self.pointer(x, y, buttons=0)
        # Keep the connection open after release: closing the RFB
        # client immediately drops queued pointer events before
        # the TCG guest drains its virtio-input queue — half the
        # pad digits never reached the guest in masked proof
        # (2026-12-23), even with 25 s between taps.
        time.sleep(1.0)

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass
