// SevynOS — expo-file-system backed by the host's per-app document
// directory (v2/rn/host/secure-store.h AppFiles via Sevyn.appFile*).
//
// This replaces the M6 tmp-only stub: files under Paths.document
// (Tokrah's saved-user profile) now persist across relaunch and
// reboot in the app's own directory on the data disk. Uris are
// sevyn-app://documents/<relative> (cache: sevyn-app://cache/...);
// the host re-validates every relative path, so a bundle cannot
// escape its own directory. When there is no host (Node harness),
// an in-memory map keeps within-launch round-trips working; on
// device the host is always present and failures throw.
const DOCUMENT_URI = "sevyn-app://documents/";
const CACHE_URI = "sevyn-app://cache/";
const memory = new Map();

function host() {
  if (
    typeof Sevyn !== "undefined" &&
    Sevyn &&
    typeof Sevyn.appFileRead === "function" &&
    typeof Sevyn.appFileWrite === "function" &&
    typeof Sevyn.appFileDelete === "function" &&
    typeof Sevyn.appFileInfo === "function"
  )
    return Sevyn;
  return null;
}

// Uri -> host relative path. Accepts the document/cache uris this
// module hands out, plus bare relative paths. Anything else
// (absolute filesystem paths, other schemes) is rejected here and
// again host-side.
function toRelative(uri) {
  const s = String(uri);
  if (s.startsWith(DOCUMENT_URI)) return s.slice(DOCUMENT_URI.length);
  if (s.startsWith(CACHE_URI)) return ".cache/" + s.slice(CACHE_URI.length);
  if (s.startsWith("file://")) {
    // Legacy code sometimes concatenates documentDirectory (now a
    // sevyn-app uri) — a real file:// path is never ours.
    throw new Error("expo-file-system: file:// paths are not supported");
  }
  return s.replace(/^\.\//, "");
}

// Byte-exact copy of a device file (file:///data/...) into the
// app's files dir via the host's Sevyn.appFileCopyFrom — the
// media-picker finish path (Tokrah copyToTokrahCache). The host
// allowlists media roots, rejects traversal, streams the copy
// (no 16 MiB text cap). Older nightlies lack the host function:
// throw honestly rather than corrupting media through the text
// API. Returns the copied byte count when the host reports it.
function copyFromDeviceFile(fromUri, toUri) {
  const src = decodeURIComponent(String(fromUri).replace(/^file:\/\//, ""));
  const rel = toRelative(toUri);
  const h =
    typeof Sevyn !== "undefined" && Sevyn && typeof Sevyn.appFileCopyFrom === "function"
      ? Sevyn
      : null;
  if (!h)
    throw new Error(
      "expo-file-system: copying device media needs a newer SevynOS (appFileCopyFrom)",
    );
  const result = h.appFileCopyFrom(src, rel);
  if (result === false || result == null)
    throw new Error("expo-file-system: copy from " + src + " was refused");
  return result;
}

function readSync(uri) {
  const rel = toRelative(uri);
  const h = host();
  if (h) {
    const data = h.appFileRead(rel);
    return data == null ? "" : data;
  }
  return memory.has(rel) ? memory.get(rel) : "";
}

function writeSync(uri, data) {
  const rel = toRelative(uri);
  const h = host();
  if (h) {
    h.appFileWrite(rel, String(data));
    return;
  }
  memory.set(rel, String(data));
}

function deleteSync(uri) {
  const rel = toRelative(uri);
  const h = host();
  if (h) {
    h.appFileDelete(rel);
    return;
  }
  memory.delete(rel);
}

function infoSync(uri) {
  if (String(uri).startsWith("file://")) {
    // Device media: existence/size ride `sevyn files stat` when
    // the host exec surface is present (async callers get the
    // same shape; sync File.info on a device path reports the
    // last-known nothing rather than throwing).
    return {
      exists: false,
      isDirectory: false,
      uri: String(uri),
      size: 0,
      modificationTime: 0,
    };
  }
  const rel = toRelative(uri);
  const h = host();
  if (h) {
    const info = h.appFileInfo(rel);
    return {
      exists: !!info.exists,
      isDirectory: false,
      uri: String(uri),
      size: info.size || 0,
      modificationTime: info.modificationTime || 0,
    };
  }
  const data = memory.get(rel);
  return {
    exists: data != null,
    isDirectory: false,
    uri: String(uri),
    size: data ? data.length : 0,
    modificationTime: 0,
  };
}

class File {
  constructor(...parts) {
    // expo: new File(uri) or new File(directory, name).
    this.uri = parts
      .map((p) => (p && typeof p === "object" ? p.uri || "" : String(p)))
      .join("/")
      .replace(/([^:])\/{2,}/g, "$1/");
  }
  get name() {
    const parts = this.uri.split("/");
    return parts[parts.length - 1] || "";
  }
  get exists() {
    return infoSync(this.uri).exists;
  }
  get size() {
    return infoSync(this.uri).size;
  }
  get modificationTime() {
    return infoSync(this.uri).modificationTime;
  }
  async write(data, options) {
    this.writeSync(data, options);
  }
  writeSync(data, options) {
    // Base64 writes (e.g. Tokrah profile-code image) decode to a
    // binary string; the host stores UTF-8, so non-ASCII bytes are
    // not yet byte-exact — a host byte API is the follow-up.
    if (options && options.encoding === "base64" && typeof atob === "function")
      data = atob(String(data));
    writeSync(this.uri, data);
  }
  async create() {
    if (!this.exists) writeSync(this.uri, "");
  }
  createSync() {
    if (!this.exists) writeSync(this.uri, "");
  }
  async read() {
    return readSync(this.uri);
  }
  readSync() {
    return readSync(this.uri);
  }
  // expo's File.text() is what Tokrah's saved-profile read uses.
  async text() {
    return readSync(this.uri);
  }
  textSync() {
    return readSync(this.uri);
  }
  async delete() {
    deleteSync(this.uri);
  }
  deleteSync() {
    deleteSync(this.uri);
  }
  async copy(destination) {
    this.copySync(destination);
  }
  copySync(destination) {
    const to =
      destination && typeof destination === "object" ? destination.uri : destination;
    if (String(this.uri).startsWith("file://")) {
      copyFromDeviceFile(this.uri, to);
      return;
    }
    writeSync(to, readSync(this.uri));
  }
  async info() {
    return infoSync(this.uri);
  }
  infoSync() {
    return infoSync(this.uri);
  }
}

class Directory {
  constructor(...parts) {
    this.uri = parts
      .map((p) => (p && typeof p === "object" ? p.uri || "" : String(p)))
      .join("/")
      .replace(/([^:])\/{2,}/g, "$1/");
    if (!this.uri.endsWith("/")) this.uri += "/";
  }
  get exists() {
    // Directories are implicit (parents auto-create on write);
    // the document/cache roots always exist.
    return true;
  }
  async create() {}
  createSync() {}
  async delete() {}
  deleteSync() {}
  list() {
    return [];
  }
}

const Paths = {
  document: new Directory(DOCUMENT_URI),
  cache: new Directory(CACHE_URI),
  bundle: null,
};
// Tokrah concatenates Paths.document + filename in places (the M6
// stub made it a string). Keep string coercion working.
Paths.document.toString = () => DOCUMENT_URI;
Paths.cache.toString = () => CACHE_URI;

module.exports = {
  documentDirectory: DOCUMENT_URI,
  cacheDirectory: CACHE_URI,
  bundleDirectory: null,
  getInfoAsync: async (uri) => {
    if (String(uri).startsWith("file://")) {
      const scan = require("./media-scan.js");
      const path = decodeURIComponent(String(uri).replace(/^file:\/\//, ""));
      const info = await scan.statOne(path);
      return {
        exists: !!info,
        isDirectory: !!info && info.type === "d",
        uri: String(uri),
        size: info ? info.size : 0,
        modificationTime: info ? info.mtime : 0,
      };
    }
    return infoSync(uri);
  },
  readAsStringAsync: (uri) => Promise.resolve().then(() => readSync(uri)),
  writeAsStringAsync: (uri, data) => Promise.resolve().then(() => writeSync(uri, data)),
  deleteAsync: (uri) => Promise.resolve().then(() => deleteSync(uri)),
  moveAsync: ({ from, to }) =>
    Promise.resolve().then(() => {
      writeSync(to, readSync(from));
      deleteSync(from);
    }),
  copyAsync: ({ from, to }) =>
    Promise.resolve().then(() => {
      if (String(from).startsWith("file://")) {
        copyFromDeviceFile(from, to);
        return;
      }
      writeSync(to, readSync(from));
    }),
  makeDirectoryAsync: () => Promise.resolve(),
  readDirectoryAsync: () => Promise.resolve([]),
  downloadAsync: (uri) =>
    Promise.resolve({ uri: uri || "", status: 200, headers: {}, md5: "" }),
  getContentUriAsync: (uri) => Promise.resolve(uri || ""),
  getFreeDiskStorageAsync: () => Promise.resolve(0),
  getTotalDiskCapacityAsync: () => Promise.resolve(0),
  EncodingType: { UTF8: "utf8", Base64: "base64" },
  File,
  Directory,
  Paths,
  UploadType: { BINARY_CONTENT: 0, MULTIPART: 1 },
};
