// SevynOS v2 — loopback WebSocket echo server for the Fabric
// WebSocket probe (v2/rn/host/test-fabric-websocket.sh).
//
// Stdlib only (node:http + node:crypto, no npm deps): answers the
// Upgrade, echoes text/binary frames, answers ping with pong, echoes
// close frames. Listens on 127.0.0.1:0 and prints
// `WS_SERVER_PORT=<port>` on stdout — the probe script reads the
// port and substitutes it into the bundle. Nothing here is
// production code; it is the probe's peer, the same role the C++
// server in test-websocket.cc plays for the native test.
import http from "node:http";
import crypto from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function sendFrame(socket, opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  socket.write(Buffer.concat([header, payload]));
}

const server = http.createServer((req, res) => {
  res.writeHead(404);
  res.end();
});

server.on("upgrade", (req, socket, head) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = crypto
    .createHash("sha1")
    .update(key + GUID)
    .digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      let mask = null;
      if (masked) {
        if (buf.length < off + 4) return;
        mask = buf.subarray(off, off + 4);
        off += 4;
      }
      if (buf.length < off + len) return;
      let payload = buf.subarray(off, off + len);
      if (mask) {
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      buf = buf.subarray(off + len);
      if (opcode === 0x9) {
        sendFrame(socket, 0xa, payload); // ping -> pong
        continue;
      }
      if (opcode === 0xa) continue; // pong -> ignored
      if (opcode === 0x8) {
        sendFrame(socket, 0x8, payload); // close -> echo, then end
        socket.end();
        return;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        sendFrame(socket, opcode, payload); // echo text / binary
        continue;
      }
      socket.destroy();
      return;
    }
  });
  socket.on("error", () => {});
});

server.on("error", (e) => {
  console.error("server error:", e.message);
  process.exit(1);
});

server.listen(0, "127.0.0.1", () => {
  console.log(`WS_SERVER_PORT=${server.address().port}`);
});
