// Wave B: expo-image real rendering + expo-file-system silent-fake
// purge. Run: node v2/app-build/test-expo-wave-b-image-fs.js
//
// react/react-native are stubbed through Module._load (sentinel
// components prove expo-image renders the RN Image, not a grey
// placeholder View). The fake Sevyn host implements the appFile*
// text API over a Map plus the sevyn CLI files verbs the module
// consults (list/stat/delete/mkdir/volumes) over the same store,
// so exec-union, disk storage and pre-index files are exercised.
"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const Module = require("node:module");
const path = require("node:path");

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed++;
}
async function rejectsWith(name, promise, code) {
  let err = null;
  try {
    await promise;
  } catch (e) {
    err = e;
  }
  check(name, !!err && (code === undefined || err.code === code));
  return err;
}

// Capture loud warnings instead of printing them.
const warnings = [];
const origWarn = console.warn;
const origError = console.error;
console.warn = (...args) => warnings.push(args.join(" "));
console.error = (...args) => warnings.push(args.join(" "));

// --- React / RN stubs ----------------------------------------------
let currentInstance = null;
let pendingEffects = [];
const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat() };
  },
  useState(initial) {
    const inst = currentInstance;
    const index = inst.index++;
    if (!inst.slots[index]) {
      const slot = { value: initial };
      slot.setter = (next) => {
        slot.value = typeof next === "function" ? next(slot.value) : next;
      };
      inst.slots[index] = slot;
    }
    return [inst.slots[index].value, inst.slots[index].setter];
  },
  useRef(initial) {
    const inst = currentInstance;
    const index = inst.index++;
    if (!inst.slots[index]) inst.slots[index] = { current: initial };
    return inst.slots[index];
  },
  useEffect(fn) {
    currentInstance.index++;
    pendingEffects.push(fn);
  },
  useMemo(fn) {
    currentInstance.index++;
    return fn();
  },
  useCallback(fn) {
    currentInstance.index++;
    return fn;
  },
};
function makeInstance() {
  return { slots: [], index: 0 };
}
function render(inst, fn) {
  currentInstance = inst;
  inst.index = 0;
  pendingEffects = [];
  const out = fn();
  currentInstance = null;
  const effects = pendingEffects;
  pendingEffects = [];
  for (const effect of effects) effect();
  return out;
}

const prefetchCalls = [];
let prefetchImpl = () => Promise.resolve(true);
let getSizeImpl = (uri, headers, success) => success(640, 480);
function RNImage() {}
RNImage.prefetch = (uri, headers) => {
  prefetchCalls.push([uri, headers]);
  return prefetchImpl(uri, headers);
};
RNImage.getSizeWithHeaders = (uri, headers, success, failure) =>
  getSizeImpl(uri, headers, success, failure);
RNImage.resolveAssetSource = (source) =>
  source === 42 ? { uri: "https://cdn.test/asset.png", width: 10, height: 10 } : null;
const RNStub = { View: function View() {}, Image: RNImage };

const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "react") return ReactStub;
  if (request === "react-native") return RNStub;
  return originalLoad.call(this, request, ...args);
};

// --- fake Sevyn host -------------------------------------------------
const store = new Map(); // rel -> stored string (host text API)
const execDirs = new Set();
let execDenied = false;
let execAvailable = true;
const copiedFrom = [];

function execReply(cmd) {
  if (execDenied) return "ERR permission denied: cli.exec";
  const quoted = [...cmd.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((m) =>
    m[1].replace(/\\(.)/g, "$1"),
  );
  const realToRel = (real) =>
    real.replace(/^\/data\/sevyn\/app-data\/test\.app\/files\/?/, "");
  if (cmd.startsWith("sevyn files volumes"))
    return "0\n/\troot\t0\t999999\t111111\n/data\tdata\t0\t100000\t40000\n";
  if (cmd.startsWith("sevyn files list")) {
    const rel = realToRel(quoted[0]);
    const prefix = rel ? rel + "/" : "";
    const children = new Map();
    let dirExists = rel === "" || execDirs.has(rel);
    for (const key of store.keys()) {
      if (prefix && !key.startsWith(prefix)) continue;
      dirExists = true;
      const rest = key.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash === -1) children.set(rest, "f");
      else if (!children.has(rest.slice(0, slash)))
        children.set(rest.slice(0, slash), "d");
    }
    for (const dir of execDirs) {
      if (prefix && !dir.startsWith(prefix)) continue;
      const rest = dir.slice(prefix.length);
      if (!rest) continue;
      const slash = rest.indexOf("/");
      const name = slash === -1 ? rest : rest.slice(0, slash);
      if (!children.has(name)) children.set(name, "d");
    }
    if (!dirExists) return "1\nerror: cannot list";
    return (
      "0\n" + [...children.entries()].map(([name, type]) => type + " " + name).join("\n")
    );
  }
  if (cmd.startsWith("sevyn files stat")) {
    const rel = realToRel(quoted[0]);
    if (store.has(rel))
      return "0\n" + Buffer.byteLength(store.get(rel)) + "\t1700000000\tf\t" + quoted[0];
    const prefix = rel + "/";
    const isDir =
      execDirs.has(rel) || [...store.keys()].some((k) => k.startsWith(prefix));
    if (isDir) return "0\n4096\t1700000000\td\t" + quoted[0];
    if (quoted[0].startsWith("/data/photos/"))
      return "0\n100\t1700000000\tf\t" + quoted[0];
    return "0\n-1\t0\t?\t" + quoted[0];
  }
  if (cmd.startsWith("sevyn files delete")) {
    const rel = realToRel(quoted[0]);
    const prefix = rel + "/";
    let removed = execDirs.delete(rel);
    for (const key of [...store.keys()])
      if (key === rel || key.startsWith(prefix)) {
        store.delete(key);
        removed = true;
      }
    for (const dir of [...execDirs]) if (dir.startsWith(prefix)) execDirs.delete(dir);
    return removed ? "0\ndeleted" : "1\nerror: no such";
  }
  if (cmd.startsWith("sevyn files mkdir")) {
    const rel = realToRel(quoted[0]);
    if (rel) execDirs.add(rel);
    return "0\ncreated";
  }
  if (cmd.startsWith("sevyn files copy")) {
    const from = realToRel(quoted[0]);
    const to = realToRel(quoted[1]);
    if (!store.has(from)) return "1\nerror: no such";
    store.set(to, store.get(from));
    return "0\ncopied";
  }
  return "1\nerror: unknown command";
}

global.Sevyn = {
  appId: "test.app",
  appFileRead: (rel) => (store.has(rel) ? store.get(rel) : null),
  appFileWrite: (rel, data) => {
    store.set(rel, String(data));
    return true;
  },
  appFileDelete: (rel) => {
    store.delete(rel);
    return true;
  },
  appFileInfo: (rel) => ({
    exists: store.has(rel),
    size: store.has(rel) ? Buffer.byteLength(store.get(rel)) : 0,
    modificationTime: store.has(rel) ? 1700000000 : 0,
  }),
  appFileCopyFrom: (src, rel) => {
    copiedFrom.push([src, rel]);
    // Raw bytes land on disk; the text API would read them lossy.
    store.set(rel, "\ufffd\ufffdraw-bytes");
    return { size: 1234 };
  },
  exec: (cmd) => (execAvailable ? execReply(cmd) : "ERR permission denied: cli.exec"),
  execAsync: (cmd) =>
    execAvailable
      ? Promise.resolve(execReply(cmd))
      : Promise.reject(new Error("ERR permission denied: cli.exec")),
};

function freshModules() {
  for (const name of [
    "./stubs/stub-expo-file-system",
    "./stubs/stub-expo-image",
    "./stubs/image-source",
    "./stubs/unsupported",
    "./stubs/media-scan",
  ])
    delete require.cache[require.resolve(path.join(__dirname, name))];
  return {
    FS: require(path.join(__dirname, "stubs/stub-expo-file-system")),
    ExpoImage: require(path.join(__dirname, "stubs/stub-expo-image")),
  };
}
let { FS, ExpoImage } = freshModules();
const Image = ExpoImage.Image;
const doc = FS.documentDirectory;

(async () => {
  // ---------- expo-file-system: encoding / position / length ------
  await FS.writeAsStringAsync(doc + "notes/hello.txt", "héllo world");
  check(
    "utf8 write/read round-trips (parent auto-created)",
    (await FS.readAsStringAsync(doc + "notes/hello.txt")) === "héllo world",
  );
  check(
    "base64 read of utf8 file is the utf8 bytes",
    (await FS.readAsStringAsync(doc + "notes/hello.txt", { encoding: "base64" })) ===
      Buffer.from("héllo world", "utf8").toString("base64"),
  );
  check(
    "position/length slice bytes for utf8",
    (await FS.readAsStringAsync(doc + "notes/hello.txt", { position: 7, length: 5 })) ===
      "world",
  );
  check(
    "position/length slice bytes for base64",
    (await FS.readAsStringAsync(doc + "notes/hello.txt", {
      encoding: "base64",
      position: 0,
      length: 3,
    })) === Buffer.from("hé", "utf8").toString("base64"),
  );
  const allBytes = new Uint8Array(256).map((_, i) => i);
  const allB64 = Buffer.from(allBytes).toString("base64");
  await FS.writeAsStringAsync(doc + "bin/all.dat", allB64, { encoding: "base64" });
  check(
    "base64 write/read byte-exact for all 256 bytes",
    (await FS.readAsStringAsync(doc + "bin/all.dat", { encoding: "base64" })) === allB64,
  );
  const binFile = new FS.File(FS.Paths.document, "bin/all.dat");
  check(
    "File.bytes byte-exact + size is real byte count",
    Buffer.from(binFile.bytesSync()).equals(Buffer.from(allBytes)) &&
      binFile.size === 256,
  );
  const binInfo = await FS.getInfoAsync(doc + "bin/all.dat", { md5: true });
  check(
    "getInfoAsync size/md5 real",
    binInfo.exists &&
      !binInfo.isDirectory &&
      binInfo.size === 256 &&
      binInfo.md5 === crypto.createHash("md5").update(allBytes).digest("hex"),
  );
  await rejectsWith(
    "invalid base64 rejects",
    FS.writeAsStringAsync(doc + "bin/bad.dat", "!!not-base64!!", { encoding: "base64" }),
    "ERR_INVALID_BASE64",
  );
  await rejectsWith(
    "unknown encoding rejects unsupported",
    FS.readAsStringAsync(doc + "notes/hello.txt", { encoding: "hex" }),
    "ERR_SEVYNOS_UNSUPPORTED",
  );
  await rejectsWith(
    "reading a missing file rejects",
    FS.readAsStringAsync(doc + "nope.txt"),
    "ENOENT",
  );
  const markerText = "\u0000sevyn-fs-b64-v1:not-an-envelope";
  await FS.writeAsStringAsync(doc + "marker.txt", markerText);
  check(
    "envelope-marker text round-trips as text",
    (await FS.readAsStringAsync(doc + "marker.txt")) === markerText,
  );

  // ---------- directories ------------------------------------------
  await rejectsWith(
    "makeDirectory without intermediates rejects when parent missing",
    FS.makeDirectoryAsync(doc + "deep/deeper"),
    "ENOENT",
  );
  await FS.makeDirectoryAsync(doc + "deep/deeper", { intermediates: true });
  check(
    "Directory.exists true for created, false for missing",
    new FS.Directory(doc + "deep/deeper").exists &&
      !new FS.Directory(doc + "never-created").exists,
  );
  check(
    "readDirectoryAsync lists real children, hides index/cache",
    JSON.stringify(await FS.readDirectoryAsync(doc)) ===
      JSON.stringify(["bin", "deep", "marker.txt", "notes"]),
  );
  const rootList = new FS.Directory(FS.Paths.document).list();
  check(
    "Directory.list returns File/Directory objects",
    rootList.some((x) => x instanceof FS.Directory && x.name === "notes") &&
      rootList.some((x) => x instanceof FS.File && x.name === "marker.txt"),
  );
  const dirInfo = await FS.getInfoAsync(doc + "notes");
  check("getInfoAsync directory", dirInfo.exists && dirInfo.isDirectory);
  let threw = false;
  try {
    new FS.Directory(doc + "notes").create();
  } catch (e) {
    threw = true;
  }
  check("Directory.create on existing throws", threw);
  new FS.Directory(doc + "notes").create({ idempotent: true });
  check("Directory.create idempotent ok", true);

  // Pre-index file (written outside the module) seen via CLI union.
  store.set("preindex.txt", "old");
  check(
    "readDirectoryAsync unions pre-index files via sevyn CLI",
    (await FS.readDirectoryAsync(doc)).includes("preindex.txt"),
  );
  execDenied = true;
  await rejectsWith(
    "listing unknown directory without CLI rejects loud, not []",
    FS.readDirectoryAsync(doc + "ghost-dir"),
    "ERR_SEVYNOS_UNSUPPORTED",
  );
  execDenied = false;

  // ---------- File class --------------------------------------------
  const f = new FS.File(FS.Paths.cache, "scratch.txt");
  check("cache file starts missing", !f.exists && f.size === null);
  f.create();
  f.write("abc");
  f.write(new Uint8Array([100, 101, 102]), { append: true });
  check("File.write string + append bytes", (await f.text()) === "abcdef");
  threw = false;
  try {
    f.create();
  } catch (e) {
    threw = true;
  }
  check("File.create on existing throws", threw);
  f.create({ overwrite: true });
  check("File.create overwrite truncates", f.size === 0);
  const handle = f.open();
  handle.writeBytes(new Uint8Array([104, 105]));
  handle.offset = 0;
  check(
    "FileHandle write/read/offset",
    Buffer.from(handle.readBytes(2)).toString() === "hi" && handle.size === 2,
  );
  handle.close();
  check(
    "document listing hides cache contents",
    !(await FS.readDirectoryAsync(doc)).includes("scratch.txt"),
  );

  // ---------- copy / move / delete ----------------------------------
  await FS.copyAsync({ from: doc + "bin/all.dat", to: doc + "bin/copy.dat" });
  check(
    "copyAsync byte-exact",
    (await FS.readAsStringAsync(doc + "bin/copy.dat", { encoding: "base64" })) === allB64,
  );
  await FS.moveAsync({ from: doc + "bin/copy.dat", to: doc + "bin/moved.dat" });
  check(
    "moveAsync moves and removes source",
    (await FS.getInfoAsync(doc + "bin/moved.dat")).exists &&
      !(await FS.getInfoAsync(doc + "bin/copy.dat")).exists,
  );
  await FS.copyAsync({
    from: "file:///data/photos/old.jpg",
    to: FS.cacheDirectory + "picked.jpg",
  });
  check(
    "copyAsync from device media uses appFileCopyFrom",
    copiedFrom.length === 1 && copiedFrom[0][0] === "/data/photos/old.jpg",
  );
  const pickedInfo = await FS.getInfoAsync(FS.cacheDirectory + "picked.jpg");
  check("raw-copied file info size real", pickedInfo.exists && pickedInfo.size === 1234);
  await rejectsWith(
    "reading raw-copied binary rejects loud instead of corrupting",
    FS.readAsStringAsync(FS.cacheDirectory + "picked.jpg", { encoding: "base64" }),
    "ERR_SEVYNOS_UNSUPPORTED",
  );
  await rejectsWith(
    "deleteAsync missing rejects",
    FS.deleteAsync(doc + "missing.txt"),
    "ENOENT",
  );
  await FS.deleteAsync(doc + "missing.txt", { idempotent: true });
  check("deleteAsync idempotent resolves", true);
  await FS.makeDirectoryAsync(doc + "tree/sub", { intermediates: true });
  await FS.writeAsStringAsync(doc + "tree/sub/leaf.txt", "leaf");
  await FS.deleteAsync(doc + "tree");
  check(
    "deleteAsync directory is recursive",
    !(await FS.getInfoAsync(doc + "tree/sub/leaf.txt")).exists &&
      !new FS.Directory(doc + "tree").exists,
  );

  // ---------- download / upload --------------------------------------
  const payload = new Uint8Array([137, 80, 78, 71, 0, 255, 1, 2]);
  global.fetch = async (url, opts) => ({
    status: url.includes("missing") ? 404 : 200,
    headers: new Map([["content-type", "image/png"]]),
    arrayBuffer: async () =>
      (url.includes("missing") ? new TextEncoder().encode("not here") : payload).buffer,
  });
  const dl = await FS.downloadAsync("https://cdn.test/pic.png", doc + "dl/pic.png", {
    md5: true,
  });
  check(
    "downloadAsync fetches, writes byte-exact, reports status/headers/md5",
    dl.status === 200 &&
      dl.headers["content-type"] === "image/png" &&
      dl.md5 === crypto.createHash("md5").update(payload).digest("hex") &&
      Buffer.from(new FS.File(doc + "dl/pic.png").bytesSync()).equals(
        Buffer.from(payload),
      ),
  );
  const dl404 = await FS.downloadAsync(
    "https://cdn.test/missing.png",
    doc + "dl/404.txt",
  );
  check(
    "downloadAsync 404 resolves with status and body written",
    dl404.status === 404 &&
      (await FS.readAsStringAsync(doc + "dl/404.txt")) === "not here",
  );
  global.fetch = async () => {
    throw new Error("network down");
  };
  await rejectsWith(
    "downloadAsync network failure rejects",
    FS.downloadAsync("https://cdn.test/x.png", doc + "dl/x.png"),
  );
  check(
    "failed download writes nothing",
    !(await FS.getInfoAsync(doc + "dl/x.png")).exists,
  );
  await rejectsWith(
    "downloadAsync non-http rejects unsupported",
    FS.downloadAsync("ftp://cdn.test/x", doc + "dl/y"),
    "ERR_SEVYNOS_UNSUPPORTED",
  );

  // Resumable: pause mid-stream, then Range-resume to completion.
  const full = new Uint8Array(10).map((_, i) => i + 1);
  let abortListener = null;
  global.fetch = async (url, opts) => {
    if (opts.headers && opts.headers.Range) {
      check("resume sends Range header", opts.headers.Range === "bytes=4-");
      return {
        status: 206,
        headers: new Map([["content-length", "6"]]),
        arrayBuffer: async () => full.slice(4).buffer,
      };
    }
    return {
      status: 200,
      headers: new Map([["content-length", "10"]]),
      body: {
        getReader: () => {
          let sent = false;
          return {
            read: () =>
              new Promise((resolve, reject) => {
                if (!sent) {
                  sent = true;
                  resolve({ done: false, value: full.slice(0, 4) });
                  return;
                }
                abortListener = () => reject(new Error("aborted"));
                if (opts.signal) opts.signal.addEventListener("abort", abortListener);
              }),
          };
        },
      },
    };
  };
  const progress = [];
  const resumable = FS.createDownloadResumable(
    "https://cdn.test/big.bin",
    doc + "dl/big.bin",
    {},
    (p) => progress.push(p.totalBytesWritten),
  );
  const downloadPromise = resumable.downloadAsync();
  await new Promise((r) => setTimeout(r, 10));
  const pauseState = await resumable.pauseAsync();
  const pausedResult = await downloadPromise;
  check(
    "pauseAsync keeps partial bytes + savable resumeData",
    pausedResult === undefined &&
      pauseState.resumeData === "4" &&
      new FS.File(doc + "dl/big.bin").size === 4 &&
      progress.includes(4),
  );
  const resumed = await resumable.resumeAsync();
  check(
    "resumeAsync Range-completes byte-exact",
    resumed.status === 206 &&
      Buffer.from(new FS.File(doc + "dl/big.bin").bytesSync()).equals(Buffer.from(full)),
  );

  let uploadSeen = null;
  global.fetch = async (url, opts) => {
    uploadSeen = { url, opts };
    return {
      status: 201,
      headers: new Map(),
      text: async () => "created",
    };
  };
  const up = await FS.uploadAsync("https://api.test/upload", doc + "dl/pic.png", {
    uploadType: FS.UploadType.BINARY_CONTENT,
    mimeType: "image/png",
  });
  check(
    "uploadAsync binary sends exact bytes",
    up.status === 201 &&
      up.body === "created" &&
      Buffer.from(uploadSeen.opts.body).equals(Buffer.from(payload)) &&
      uploadSeen.opts.headers["Content-Type"] === "image/png",
  );
  await FS.uploadAsync("https://api.test/upload", doc + "dl/pic.png", {
    uploadType: FS.UploadType.MULTIPART,
    fieldName: "photo",
    parameters: { album: "cats" },
  });
  const multipart = Buffer.from(uploadSeen.opts.body).toString("latin1");
  check(
    "uploadAsync multipart carries field, filename, params, bytes",
    multipart.includes('name="photo"; filename="pic.png"') &&
      multipart.includes('name="album"') &&
      multipart.includes("cats") &&
      uploadSeen.opts.headers["Content-Type"].startsWith(
        "multipart/form-data; boundary=",
      ),
  );

  // ---------- disk storage -------------------------------------------
  check(
    "getFreeDiskStorageAsync from sevyn files volumes /data",
    (await FS.getFreeDiskStorageAsync()) === 40000,
  );
  check(
    "getTotalDiskCapacityAsync from sevyn files volumes /data",
    (await FS.getTotalDiskCapacityAsync()) === 100000,
  );
  execDenied = true;
  await rejectsWith(
    "disk storage rejects loud when CLI denied, not 0",
    FS.getFreeDiskStorageAsync(),
    "ERR_SEVYNOS_UNSUPPORTED",
  );
  execDenied = false;
  await rejectsWith(
    "StorageAccessFramework rejects unsupported",
    FS.StorageAccessFramework.requestDirectoryPermissionsAsync(),
    "ERR_SEVYNOS_UNSUPPORTED",
  );
  check("Paths.bundle is null, not fabricated", FS.Paths.bundle === null);

  // ---------- relaunch persistence ------------------------------------
  ({ FS, ExpoImage } = freshModules());
  check(
    "relaunch: file + index survive fresh module state",
    (await FS.readAsStringAsync(doc + "notes/hello.txt")) === "héllo world" &&
      (await FS.readDirectoryAsync(doc)).includes("notes"),
  );
  const Image2 = ExpoImage.Image;

  // ---------- expo-image rendering ------------------------------------
  const inst = makeInstance();
  let tree = render(inst, () =>
    Image2({
      source: { uri: "https://cdn.test/a.jpg" },
      contentFit: "cover",
      style: { width: 10 },
    }),
  );
  check(
    "remote source renders RN Image, not grey placeholder",
    tree.type === RNStub.Image &&
      tree.props.source.uri === "https://cdn.test/a.jpg" &&
      tree.props.resizeMode === "cover",
  );
  tree = render(makeInstance(), () =>
    Image2({ source: "data:image/png;base64,iVBORw0KGgo=", contentFit: "contain" }),
  );
  check(
    "data URI + string source render RN Image contain",
    tree.type === RNStub.Image &&
      tree.props.resizeMode === "contain" &&
      tree.props.source.uri.startsWith("data:image/png"),
  );
  tree = render(makeInstance(), () =>
    Image2({ source: { uri: "file:///data/photos/old.jpg" }, contentFit: "fill" }),
  );
  check(
    "file URI renders RN Image stretch",
    tree.type === RNStub.Image && tree.props.resizeMode === "stretch",
  );
  tree = render(makeInstance(), () => Image2({ source: 42 }));
  check(
    "numeric asset passes through",
    tree.type === RNStub.Image && tree.props.source === 42,
  );

  // Event translation.
  const events = [];
  tree = render(makeInstance(), () =>
    Image2({
      source: { uri: "https://cdn.test/b.png" },
      onLoadStart: () => events.push(["start"]),
      onProgress: (e) => events.push(["progress", e.loaded, e.total]),
      onLoad: (e) =>
        events.push(["load", e.source.width, e.source.mediaType, e.cacheType]),
      onError: (e) => events.push(["error", e.error]),
    }),
  );
  tree.props.onLoadStart();
  tree.props.onLoadStart();
  tree.props.onProgress({ nativeEvent: { loaded: 5, total: 9 } });
  tree.props.onLoad({ nativeEvent: { source: { uri: "x", width: 640, height: 480 } } });
  check(
    "events translated to expo shapes, loadStart once",
    JSON.stringify(events) ===
      JSON.stringify([
        ["start"],
        ["progress", 5, 9],
        ["load", 640, "image/png", "unknown"],
      ]),
  );

  // AVIF fallback ladder.
  const avifInst = makeInstance();
  const avifErrors = [];
  const avifProps = {
    source: { uri: "https://cdn.test/users/u1/avatar/abc.avif" },
    onError: (e) => avifErrors.push(e.error),
  };
  tree = render(avifInst, () => Image2(avifProps));
  check("AVIF original first", tree.props.source.uri.endsWith(".avif"));
  tree.props.onError({ nativeEvent: { error: "no avif" } });
  tree = render(avifInst, () => Image2(avifProps));
  check(
    "AVIF error falls back to WebP sibling without caller onError",
    tree.props.source.uri.includes(".webp") && avifErrors.length === 0,
  );

  // Placeholder + contentPosition geometry.
  const geoInst = makeInstance();
  const geoProps = {
    source: { uri: "https://cdn.test/c.jpg" },
    contentFit: "cover",
    contentPosition: "top left",
    placeholder: "#112233",
    style: { width: 100, height: 100 },
  };
  tree = render(geoInst, () => Image2(geoProps));
  const placeholderView = tree.children.find(
    (c) => c && c.props && c.props.style && c.props.style.backgroundColor === "#112233",
  );
  const innerImage = tree.children.find((c) => c && c.type === RNStub.Image);
  check(
    "placeholder paints behind inner RN Image in wrapper",
    tree.type === RNStub.View && !!placeholderView && !!innerImage,
  );
  tree.props.onLayout({ nativeEvent: { layout: { width: 100, height: 100 } } });
  innerImage.props.onLoad({
    nativeEvent: { source: { uri: "x", width: 200, height: 100 } },
  });
  tree = render(geoInst, () => Image2(geoProps));
  const fitted = tree.children.find((c) => c && c.type === RNStub.Image);
  check(
    "contentPosition top-left exact fit geometry",
    fitted.props.style.width === 200 &&
      fitted.props.style.height === 100 &&
      fitted.props.style.left === 0 &&
      fitted.props.style.top === 0,
  );

  // sevyn-app:// source resolves through expo-file-system bytes.
  await FS.writeAsStringAsync(
    doc + "dl/from-app.png",
    Buffer.from(payload).toString("base64"),
    {
      encoding: "base64",
    },
  );
  const appInst = makeInstance();
  tree = render(appInst, () => Image2({ source: { uri: doc + "dl/from-app.png" } }));
  await new Promise((r) => setTimeout(r, 10));
  tree = render(appInst, () => Image2({ source: { uri: doc + "dl/from-app.png" } }));
  check(
    "sevyn-app:// source paints via data URI of exact bytes",
    tree.type === RNStub.Image &&
      tree.props.source.uri ===
        "data:image/png;base64," + Buffer.from(payload).toString("base64"),
  );

  // Blurhash source: DC colour, warned.
  tree = render(makeInstance(), () =>
    Image2({ source: { blurhash: "LEHV6nWB2yk8pyo0adR*.7kCMdnj" }, style: { width: 5 } }),
  );
  check(
    "blurhash source paints DC colour view",
    tree.type === RNStub.View &&
      tree.children.some(
        (c) => c && c.props.style && /^rgb\(/.test(c.props.style.backgroundColor || ""),
      ),
  );

  // ---------- expo-image statics ---------------------------------------
  prefetchCalls.length = 0;
  check(
    "prefetch real via RN Image.prefetch with headers",
    (await Image2.prefetch(
      { uri: "https://cdn.test/p.jpg", headers: { Authorization: "x" } },
      "memory-disk",
    )) === true &&
      prefetchCalls.length === 1 &&
      prefetchCalls[0][0] === "https://cdn.test/p.jpg" &&
      prefetchCalls[0][1].Authorization === "x",
  );
  prefetchImpl = () => Promise.reject(new Error("HTTP 500"));
  check(
    "prefetch failure resolves false, not fake true",
    (await Image2.prefetch("https://cdn.test/fail.jpg")) === false,
  );
  prefetchImpl = () => Promise.resolve(true);
  await rejectsWith(
    "prefetch cachePolicy none rejects unsupported",
    Image2.prefetch("https://cdn.test/p.jpg", "none"),
    "ERR_SEVYNOS_UNSUPPORTED",
  );
  const ref = await Image2.loadAsync({ uri: "https://cdn.test/ref.png" });
  check(
    "loadAsync resolves ImageRef with real size",
    ref.uri === "https://cdn.test/ref.png" &&
      ref.width === 640 &&
      ref.height === 480 &&
      ref.mediaType === "image/png",
  );
  tree = render(makeInstance(), () => Image2({ source: ref }));
  check(
    "loadAsync ref renders back through RN Image",
    tree.type === RNStub.Image && tree.props.source.uri === ref.uri,
  );
  getSizeImpl = (uri, headers, success, failure) => failure(new Error("decode failed"));
  await rejectsWith(
    "loadAsync failure rejects with real error",
    Image2.loadAsync("https://cdn.test/bad.png"),
  );
  getSizeImpl = (uri, headers, success) => success(640, 480);
  const warningsBefore = warnings.length;
  check(
    "clearMemoryCache/clearDiskCache resolve false honestly",
    (await Image2.clearMemoryCache()) === false &&
      (await Image2.clearDiskCache()) === false,
  );
  check(
    "cache clear warns loud",
    warnings.slice(warningsBefore).some((w) => w.includes("clearMemoryCache")),
  );
  await rejectsWith(
    "generateBlurhashAsync rejects unsupported",
    ExpoImage.generateBlurhashAsync(doc + "dl/pic.png"),
    "ERR_SEVYNOS_UNSUPPORTED",
  );

  // useImage + ImageBackground.
  const hookInst = makeInstance();
  let hookRef = render(hookInst, () => ExpoImage.useImage("https://cdn.test/hook.png"));
  await new Promise((r) => setTimeout(r, 10));
  hookRef = render(hookInst, () => ExpoImage.useImage("https://cdn.test/hook.png"));
  check("useImage resolves loaded ref", !!hookRef && hookRef.width === 640);
  tree = render(makeInstance(), () =>
    ExpoImage.ImageBackground({
      source: { uri: "https://cdn.test/bg.jpg" },
      style: { flex: 1 },
      children: "child",
    }),
  );
  check(
    "ImageBackground wraps ExpoImage + children",
    tree.type === RNStub.View &&
      tree.children.includes("child") &&
      tree.children.some((c) => c && c.type === Image2),
  );

  console.warn = origWarn;
  console.error = origError;
  process.stdout.write("expo-wave-b-image-fs: " + passed + " passed\n");
})().catch((e) => {
  console.warn = origWarn;
  console.error = origError;
  console.error(e);
  process.exit(1);
});
