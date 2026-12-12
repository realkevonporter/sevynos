// SevynOS casting — binary property list (bplist00) codec (v2/cast).
//
// AirPlay 2 SETUP / SETRATEANCHORTIME / FLUSHBUFFERED bodies and
// /info, /feedback, /command payloads are binary plists. This is a
// from-scratch encoder + decoder for the subset the protocol uses:
// dict, array, string (ASCII + UTF-16BE), data, int (incl. 64-bit),
// real, bool, null. No deps; round-trip + golden-vector tested in
// test-cast.mjs (golden bytes cross-checked against Python plistlib
// during development).

const TRAILER_LEN = 32;

function intBytes(v) {
  // Smallest of 1/2/4/8 bytes that holds the (signed) value; plist
  // ints are signed big-endian. Values >= 2^63 use 16 bytes in
  // Apple's writer; we never emit those (streamConnectionID and
  // timeline IDs are kept < 2^63 by construction).
  const b = BigInt(v);
  for (const n of [1, 2, 4, 8]) {
    const min = -(1n << BigInt(n * 8 - 1));
    const max = (1n << BigInt(n * 8 - 1)) - 1n;
    if (b >= min && b <= max) {
      const buf = Buffer.alloc(n);
      let x = b < 0n ? b + (1n << BigInt(n * 8)) : b;
      for (let i = n - 1; i >= 0; i--) {
        buf[i] = Number(x & 0xffn);
        x >>= 8n;
      }
      return buf;
    }
  }
  throw new Error("bplist: int out of range: " + v);
}

// Force a real (double) encoding for values like rate: 1.0, where
// receivers distinguish int 1 from real 1.0 in the plist.
export class PlistReal {
  constructor(value) {
    this.value = value;
  }
}

function isData(v) {
  return Buffer.isBuffer(v) || v instanceof Uint8Array;
}

// Flatten the value graph into an object table (dedup is optional in
// bplist; we emit one object per node, strings included).
function collect(value, objects) {
  const index = objects.length;
  objects.push(null); // placeholder, filled below
  let node;
  if (value === null || value === undefined) node = { kind: "null" };
  else if (value === true || value === false) node = { kind: "bool", value };
  else if (value instanceof PlistReal) node = { kind: "real", value: value.value };
  else if (typeof value === "bigint") node = { kind: "int", value };
  else if (typeof value === "number") {
    node = Number.isInteger(value)
      ? { kind: "int", value: BigInt(value) }
      : { kind: "real", value };
  } else if (typeof value === "string") node = { kind: "string", value };
  else if (isData(value)) node = { kind: "data", value: Buffer.from(value) };
  else if (Array.isArray(value)) {
    node = { kind: "array", refs: value.map((v) => collect(v, objects)) };
  } else if (typeof value === "object") {
    const entries = Object.entries(value);
    node = {
      kind: "dict",
      keyRefs: entries.map(([k]) => collect(k, objects)),
      valRefs: entries.map(([, v]) => collect(v, objects)),
    };
  } else throw new Error("bplist: cannot encode " + typeof value);
  objects[index] = node;
  return index;
}

function markerWithLength(typeNibble, length, out) {
  if (length < 15) {
    out.push(Buffer.from([(typeNibble << 4) | length]));
  } else {
    const ib = intBytes(length);
    const sizeCode = { 1: 0, 2: 1, 4: 2, 8: 3 }[ib.length];
    out.push(Buffer.from([(typeNibble << 4) | 0x0f, 0x10 | sizeCode]), ib);
  }
}

export function encodeBplist(value) {
  const objects = [];
  const top = collect(value, objects);
  const refSize = objects.length <= 0xff ? 1 : objects.length <= 0xffff ? 2 : 4;
  const writeRef = (ref) => {
    const b = Buffer.alloc(refSize);
    b.writeUIntBE(ref, 0, refSize);
    return b;
  };
  const chunks = [Buffer.from("bplist00", "ascii")];
  let offset = 8;
  const offsets = [];
  for (const node of objects) {
    offsets.push(offset);
    const out = [];
    switch (node.kind) {
      case "null":
        out.push(Buffer.from([0x00]));
        break;
      case "bool":
        out.push(Buffer.from([node.value ? 0x09 : 0x08]));
        break;
      case "int": {
        const ib = intBytes(node.value);
        const sizeCode = { 1: 0, 2: 1, 4: 2, 8: 3 }[ib.length];
        out.push(Buffer.from([0x10 | sizeCode]), ib);
        break;
      }
      case "real": {
        const b = Buffer.alloc(9);
        b[0] = 0x23; // 8-byte double
        b.writeDoubleBE(node.value, 1);
        out.push(b);
        break;
      }
      case "data":
        markerWithLength(0x4, node.value.length, out);
        out.push(node.value);
        break;
      case "string": {
        if (/^[\x00-\x7f]*$/.test(node.value)) {
          markerWithLength(0x5, node.value.length, out);
          out.push(Buffer.from(node.value, "ascii"));
        } else {
          // UTF-16BE, length in UTF-16 code units.
          const utf16 = Buffer.from(node.value, "utf16le");
          const be = Buffer.alloc(utf16.length);
          for (let i = 0; i < utf16.length; i += 2) {
            be[i] = utf16[i + 1];
            be[i + 1] = utf16[i];
          }
          markerWithLength(0x6, node.value.length, out);
          out.push(be);
        }
        break;
      }
      case "array":
        markerWithLength(0xa, node.refs.length, out);
        for (const r of node.refs) out.push(writeRef(r));
        break;
      case "dict":
        markerWithLength(0xd, node.keyRefs.length, out);
        for (const r of node.keyRefs) out.push(writeRef(r));
        for (const r of node.valRefs) out.push(writeRef(r));
        break;
    }
    const buf = Buffer.concat(out);
    chunks.push(buf);
    offset += buf.length;
  }
  const offsetTableOffset = offset;
  const maxOffset = offsetTableOffset;
  const offsetSize = maxOffset <= 0xff ? 1 : maxOffset <= 0xffff ? 2 : 4;
  for (const off of offsets) {
    const b = Buffer.alloc(offsetSize);
    b.writeUIntBE(off, 0, offsetSize);
    chunks.push(b);
  }
  const trailer = Buffer.alloc(TRAILER_LEN);
  trailer[6] = offsetSize;
  trailer[7] = refSize;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(BigInt(top), 16);
  trailer.writeBigUInt64BE(BigInt(offsetTableOffset), 24);
  chunks.push(trailer);
  return Buffer.concat(chunks);
}

export function decodeBplist(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length < 8 + TRAILER_LEN || buf.toString("ascii", 0, 6) !== "bplist") {
    throw new Error("bplist: bad header");
  }
  const trailer = buf.subarray(buf.length - TRAILER_LEN);
  const offsetSize = trailer[6];
  const refSize = trailer[7];
  const numObjects = Number(trailer.readBigUInt64BE(8));
  const top = Number(trailer.readBigUInt64BE(16));
  const offsetTableOffset = Number(trailer.readBigUInt64BE(24));
  const offsets = [];
  for (let i = 0; i < numObjects; i++) {
    offsets.push(buf.readUIntBE(offsetTableOffset + i * offsetSize, offsetSize));
  }
  const readIntAt = (pos, n) => {
    let v = 0n;
    for (let i = 0; i < n; i++) v = (v << 8n) | BigInt(buf[pos + i]);
    // Sign-extend.
    if (n > 0 && buf[pos] & 0x80) v -= 1n << BigInt(n * 8);
    return v;
  };
  const intOrBig = (v) =>
    v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(v)
      : v;
  function parseObject(index, depth) {
    if (depth > 64) throw new Error("bplist: nesting too deep");
    let pos = offsets[index];
    const marker = buf[pos++];
    const type = marker >> 4;
    let info = marker & 0x0f;
    const length = () => {
      if (info !== 0x0f) return info;
      const sizeMarker = buf[pos++];
      const n = 1 << (sizeMarker & 0x0f);
      const v = Number(readIntAt(pos, n));
      pos += n;
      return v;
    };
    switch (type) {
      case 0x0:
        if (info === 0x08) return false;
        if (info === 0x09) return true;
        return null;
      case 0x1: {
        const n = 1 << info;
        return intOrBig(readIntAt(pos, n));
      }
      case 0x2: {
        const n = 1 << info;
        return n === 4 ? buf.readFloatBE(pos) : buf.readDoubleBE(pos);
      }
      case 0x3: {
        // Date: seconds since 2001-01-01.
        return new Date((buf.readDoubleBE(pos) + 978307200) * 1000);
      }
      case 0x4: {
        const len = length();
        return Buffer.from(buf.subarray(pos, pos + len));
      }
      case 0x5: {
        const len = length();
        return buf.toString("ascii", pos, pos + len);
      }
      case 0x6: {
        const len = length();
        const be = buf.subarray(pos, pos + len * 2);
        const le = Buffer.alloc(be.length);
        for (let i = 0; i < be.length; i += 2) {
          le[i] = be[i + 1];
          le[i + 1] = be[i];
        }
        return le.toString("utf16le");
      }
      case 0x8: {
        const n = info + 1;
        return intOrBig(readIntAt(pos, n));
      }
      case 0xa: {
        const len = length();
        const arr = [];
        for (let i = 0; i < len; i++) {
          arr.push(parseObject(buf.readUIntBE(pos + i * refSize, refSize), depth + 1));
        }
        return arr;
      }
      case 0xd: {
        const len = length();
        const dict = {};
        for (let i = 0; i < len; i++) {
          const k = parseObject(buf.readUIntBE(pos + i * refSize, refSize), depth + 1);
          const v = parseObject(
            buf.readUIntBE(pos + (len + i) * refSize, refSize),
            depth + 1,
          );
          dict[String(k)] = v;
        }
        return dict;
      }
      default:
        throw new Error("bplist: unknown type " + type);
    }
  }
  return parseObject(top, 0);
}
