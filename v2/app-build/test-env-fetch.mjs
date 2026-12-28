// Host-side tests for the fetch/XHR stack in v2/app-build/env.js and
// v2/tokrah/shim/env.js (the shared section must stay in parity).
//
// Each env file is loaded in a fresh vm context with no fetch /
// Headers / Request / Response / AbortController / FormData / Blob /
// XMLHttpRequest globals, so the Sevyn implementations install, and
// a mocked transport: __sevynHttpRequest for the harness path, plus
// a Sevyn.execAsync mock for the `sevyn net fetch` CLI path
// (staged-file transport: stage-append/stage-read base64 chunks,
// --data-stage/--out-stage, exact binary both ways).
//
// Run: node v2/app-build/test-env-fetch.mjs
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const HERE = dirname(fileURLToPath(import.meta.url));
const ENV_FILES = [join(HERE, "env.js"), join(HERE, "..", "tokrah", "shim", "env.js")];

let failures = 0;
function check(name, cond, detail = "") {
  console.log((cond ? "  ok: " : "FAIL: ") + name + (detail ? " " + detail : ""));
  if (!cond) failures += 1;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bytesOf = (buf) => Array.from(new Uint8Array(buf));
const latin1 = (bytes) => Buffer.from(bytes).toString("latin1");

function loadEnv(file, extra) {
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    ...extra,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(file, "utf8"), sandbox, { filename: file });
  return sandbox;
}

async function runSuite(file) {
  console.log("== " + file);
  const calls = [];
  let handler = () => Promise.resolve({ status: 200, headers: {}, body: "{}" });
  const env = loadEnv(file, {
    __sevynReadFileBytes: (path) =>
      path === "/tmp/x.jpg"
        ? Promise.resolve(new Uint8Array([0xff, 0xd8, 0x00, 0x01]))
        : Promise.reject(new Error("no such file: " + path)),
    __sevynHttpRequest: (method, url, headers, body) => {
      calls.push({ method, url, headers, body });
      return handler(method, url, headers, body);
    },
  });
  const {
    fetch,
    Headers,
    Request,
    Response,
    AbortController,
    AbortSignal,
    FormData,
    Blob,
    XMLHttpRequest,
  } = env;
  check(
    "globals installed",
    [
      fetch,
      Headers,
      Request,
      Response,
      AbortController,
      AbortSignal,
      FormData,
      Blob,
      XMLHttpRequest,
    ].every((f) => typeof f === "function"),
  );

  // ---- Headers -------------------------------------------------------
  const h = new Headers({ "X-Test": "1", "content-type": "text/plain" });
  h.append("x-test", "2");
  check("Headers get case-insensitive + combined", h.get("X-TEST") === "1, 2");
  h.set("X-Test", "3");
  check("Headers set replaces", h.get("x-test") === "3" && h.has("x-test"));
  h.delete("x-test");
  check("Headers delete", h.get("x-test") === null && !h.has("x-test"));
  const h2 = new Headers([
    ["b", "2"],
    ["a", "1"],
  ]);
  check(
    "Headers entries sorted",
    JSON.stringify([...h2.entries()]) ===
      JSON.stringify([
        ["a", "1"],
        ["b", "2"],
      ]),
  );
  check("Headers from entries iterator", new Headers(h2.entries()).get("a") === "1");
  const cookies = new Headers();
  cookies.append("set-cookie", "a=1");
  cookies.append("set-cookie", "b=2");
  check(
    "Headers getSetCookie",
    JSON.stringify(cookies.getSetCookie()) === JSON.stringify(["a=1", "b=2"]),
  );

  // ---- Blob ----------------------------------------------------------
  const blob = new Blob(["hé", new Uint8Array([0, 255])], {
    type: "Application/X-Test",
  });
  check("Blob size/type", blob.size === 5 && blob.type === "application/x-test");
  check(
    "Blob arrayBuffer bytes",
    JSON.stringify(bytesOf(await blob.arrayBuffer())) ===
      JSON.stringify([0x68, 0xc3, 0xa9, 0, 255]),
  );
  check("Blob text", (await new Blob(["héllo"]).text()) === "héllo");
  check(
    "Blob slice",
    JSON.stringify(bytesOf(await blob.slice(1, 3).arrayBuffer())) ===
      JSON.stringify([0xc3, 0xa9]),
  );

  // ---- fetch text/json + Response surface ----------------------------
  handler = () =>
    Promise.resolve({
      status: 201,
      headers: { "content-type": "application/json", "x-req": "abc" },
      body: JSON.stringify({ ok: true, n: 7 }),
    });
  const res = await fetch("https://example.test/items", {
    method: "post",
    headers: { "x-custom": "v" },
    body: JSON.stringify({ a: 1 }),
  });
  check(
    "fetch status/ok/url/redirected",
    res.status === 201 &&
      res.ok &&
      res.url === "https://example.test/items" &&
      res.redirected === false,
  );
  check("fetch response headers", res.headers.get("X-Req") === "abc");
  check(
    "fetch request reached transport as text",
    calls.at(-1).method === "POST" &&
      calls.at(-1).body === JSON.stringify({ a: 1 }) &&
      calls.at(-1).headers["x-custom"] === "v",
  );
  const resClone = res.clone();
  check("Response json", (await res.json()).n === 7);
  check(
    "Response clone text after original consumed",
    (await resClone.text()).includes('"n":7'),
  );
  check("Response bodyUsed", res.bodyUsed === true);
  let secondReadRejected = false;
  await res.text().catch(() => {
    secondReadRejected = true;
  });
  check("Response second read rejects", secondReadRejected);

  handler = () => Promise.resolve({ status: 404, headers: {}, body: "nope" });
  const missing = await fetch("https://example.test/missing");
  check(
    "fetch 404 ok=false statusText",
    !missing.ok && missing.status === 404 && missing.statusText === "Not Found",
  );
  check("fetch 404 text", (await missing.text()) === "nope");

  // ---- fetch binary ----------------------------------------------------
  handler = () =>
    Promise.resolve({
      status: 200,
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array([0, 1, 127, 128, 255]),
    });
  const bin = await fetch("https://example.test/bin");
  check(
    "fetch arrayBuffer exact binary (Uint8Array transport body)",
    JSON.stringify(bytesOf(await bin.arrayBuffer())) ===
      JSON.stringify([0, 1, 127, 128, 255]),
  );
  handler = () =>
    Promise.resolve({
      status: 200,
      headers: {},
      body: "\x00\x80\xffA",
      bodyEncoding: "latin1",
    });
  const latin = await fetch("https://example.test/latin1");
  check(
    "fetch arrayBuffer from latin1 transport body",
    JSON.stringify(bytesOf(await latin.arrayBuffer())) ===
      JSON.stringify([0, 128, 255, 65]),
  );
  handler = () => Promise.resolve({ status: 200, headers: {}, body: "héllo" });
  const utf8 = await fetch("https://example.test/utf8");
  const utf8Clone = utf8.clone();
  check("fetch text utf8", (await utf8.text()) === "héllo");
  check(
    "fetch arrayBuffer re-encodes utf8 text body",
    JSON.stringify(bytesOf(await utf8Clone.arrayBuffer())) ===
      JSON.stringify([...Buffer.from("héllo", "utf8")]),
  );
  const blobRes = await fetch("https://example.test/utf8");
  const resBlob = await blobRes.blob();
  check("Response blob", resBlob.size === 6 && (await resBlob.text()) === "héllo");

  // Binary request body reaches the transport as a Uint8Array.
  handler = () => Promise.resolve({ status: 200, headers: {}, body: "" });
  await fetch("https://example.test/upload", {
    method: "POST",
    body: new Uint8Array([9, 0, 255]),
  });
  check(
    "fetch binary request body is Uint8Array",
    ArrayBuffer.isView(calls.at(-1).body) &&
      JSON.stringify(Array.from(calls.at(-1).body)) === JSON.stringify([9, 0, 255]),
  );
  await fetch("https://example.test/upload", {
    method: "POST",
    body: new Blob(["xy"], { type: "text/plain" }),
  });
  check(
    "fetch Blob body + content-type",
    latin1(calls.at(-1).body) === "xy" &&
      calls.at(-1).headers["content-type"] === "text/plain",
  );

  // ---- Request ---------------------------------------------------------
  const req = new Request("https://example.test/r", {
    method: "PUT",
    headers: { "x-a": "1" },
    body: "payload",
  });
  check(
    "Request fields",
    req.method === "PUT" && req.headers.get("x-a") === "1" && req.url.endsWith("/r"),
  );
  check("Request text", (await req.clone().text()) === "payload");
  handler = () => Promise.resolve({ status: 200, headers: {}, body: "done" });
  const reqRes = await fetch(req);
  check(
    "fetch(Request) sends body",
    calls.at(-1).method === "PUT" &&
      calls.at(-1).body === "payload" &&
      (await reqRes.text()) === "done",
  );
  let getBodyThrew = false;
  try {
    new Request("https://example.test/r", { method: "GET", body: "x" });
  } catch {
    getBodyThrew = true;
  }
  check("Request GET with body throws", getBodyThrew);
  const direct = new Response("hi", { status: 202, headers: { "x-y": "z" } });
  check(
    "Response ctor",
    direct.status === 202 &&
      direct.ok &&
      direct.headers.get("x-y") === "z" &&
      (await direct.text()) === "hi",
  );
  check("Response.json static", (await Response.json({ a: 2 }).json()).a === 2);

  // ---- FormData --------------------------------------------------------
  const form = new FormData();
  form.append("name", "Kevon");
  form.append("name", "second");
  form.set("name", "only");
  form.append(
    "file",
    new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
    "pic.png",
  );
  check(
    "FormData get/getAll/has",
    form.get("name") === "only" && form.getAll("name").length === 1 && form.has("file"),
  );
  check(
    "FormData file entry",
    form.get("file").name === "pic.png" && form.get("file").type === "image/png",
  );
  handler = () => Promise.resolve({ status: 200, headers: {}, body: "" });
  await fetch("https://example.test/form", { method: "POST", body: form });
  const formCall = calls.at(-1);
  const formText = latin1(formCall.body);
  const boundary = /boundary=(.+)$/.exec(formCall.headers["content-type"] || "")?.[1];
  check(
    "FormData content-type boundary",
    !!boundary &&
      formCall.headers["content-type"].startsWith("multipart/form-data; boundary="),
  );
  check(
    "FormData multipart body",
    formText.includes(
      `--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\nonly\r\n`,
    ) &&
      formText.includes(
        'name="file"; filename="pic.png"\r\nContent-Type: image/png\r\n\r\n\x01\x02\x03\r\n',
      ) &&
      formText.endsWith(`--${boundary}--\r\n`),
  );
  const rnForm = new FormData();
  rnForm.append("photo", { uri: "file:///tmp/x.jpg", name: "x.jpg", type: "image/jpeg" });
  handler = () => Promise.resolve({ status: 200, headers: {}, body: "" });
  await fetch("https://example.test/form", { method: "POST", body: rnForm });
  const rnText = latin1(calls.at(-1).body);
  check(
    "FormData RN {uri} file uploads exact bytes",
    rnText.includes(
      'name="photo"; filename="x.jpg"\r\nContent-Type: image/jpeg\r\n\r\n\xff\xd8\x00\x01\r\n',
    ),
    JSON.stringify(rnText),
  );
  const badForm = new FormData();
  badForm.append("photo", {
    uri: "file:///tmp/missing.jpg",
    name: "m.jpg",
    type: "image/jpeg",
  });
  let badThrew = false;
  await fetch("https://example.test/form", { method: "POST", body: badForm }).catch(
    () => {
      badThrew = true;
    },
  );
  check("FormData RN {uri} missing file rejects", badThrew);

  // URLSearchParams body
  await fetch("https://example.test/search", {
    method: "POST",
    body: new env.URLSearchParams({ q: "a b" }),
  });
  check(
    "URLSearchParams body + content-type",
    calls.at(-1).body === "q=a+b" &&
      calls
        .at(-1)
        .headers["content-type"].startsWith("application/x-www-form-urlencoded"),
  );

  // ---- Abort -----------------------------------------------------------
  const pre = new AbortController();
  pre.abort();
  let preReason = null;
  await fetch("https://example.test/x", { signal: pre.signal }).catch((e) => {
    preReason = e;
  });
  check(
    "fetch pre-aborted rejects AbortError",
    preReason && preReason.name === "AbortError",
  );
  check(
    "AbortSignal.aborted/reason/throwIfAborted",
    pre.signal.aborted && pre.signal.reason === preReason,
  );
  let throwIfAborted = false;
  try {
    pre.signal.throwIfAborted();
  } catch {
    throwIfAborted = true;
  }
  check("throwIfAborted throws", throwIfAborted);

  handler = () => sleep(200).then(() => ({ status: 200, headers: {}, body: "late" }));
  const ctl = new AbortController();
  let abortEvents = 0;
  ctl.signal.addEventListener("abort", () => {
    abortEvents++;
  });
  const pending = fetch("https://example.test/slow", { signal: ctl.signal });
  await sleep(20);
  ctl.abort(new Error("stop"));
  let midReason = null;
  await pending.catch((e) => {
    midReason = e;
  });
  check(
    "fetch abort mid-flight rejects with reason",
    midReason && midReason.message === "stop" && abortEvents === 1,
  );
  const timed = AbortSignal.timeout(10);
  await sleep(30);
  check("AbortSignal.timeout", timed.aborted && timed.reason.name === "TimeoutError");

  // ---- XHR -------------------------------------------------------------
  function xhr(handlerFn, setup) {
    handler = handlerFn;
    return new Promise((resolve) => {
      const req2 = new XMLHttpRequest();
      const events = [];
      for (const type of [
        "loadstart",
        "readystatechange",
        "progress",
        "load",
        "loadend",
        "error",
        "abort",
        "timeout",
      ])
        req2.addEventListener(type, () => events.push(type + ":" + req2.readyState));
      const afterOpen = setup ? setup(req2) : null;
      req2.addEventListener("loadend", () => resolve({ req: req2, events }));
      req2.open("GET", "https://example.test/xhr");
      if (typeof afterOpen === "function") afterOpen(req2);
      req2.send();
    });
  }
  {
    const { req: r, events } = await xhr(() =>
      Promise.resolve({
        status: 200,
        headers: { "content-type": "application/json", "x-a": "1" },
        body: '{"v":3}',
      }),
    );
    check(
      "XHR text load",
      r.status === 200 &&
        r.responseText === '{"v":3}' &&
        r.response === '{"v":3}' &&
        r.readyState === 4,
    );
    check(
      "XHR headers",
      r.getResponseHeader("X-A") === "1" &&
        r.getAllResponseHeaders().includes("x-a: 1\r\n"),
    );
    check(
      "XHR events load+loadend",
      events.includes("load:4") && events.at(-1) === "loadend:4",
    );
    check("XHR responseURL", r.responseURL === "https://example.test/xhr");
  }
  {
    const { req: r } = await xhr(
      () =>
        Promise.resolve({
          status: 200,
          headers: { "content-type": "application/octet-stream" },
          body: new Uint8Array([0, 200, 255]),
        }),
      (q) => {
        q.responseType = "arraybuffer";
      },
    );
    check(
      "XHR responseType arraybuffer",
      JSON.stringify(bytesOf(r.response)) === JSON.stringify([0, 200, 255]),
    );
    let rtThrew = false;
    try {
      void r.responseText;
    } catch {
      rtThrew = true;
    }
    check("XHR responseText throws for arraybuffer", rtThrew);
  }
  {
    const { req: r } = await xhr(
      () =>
        Promise.resolve({
          status: 200,
          headers: { "content-type": "text/plain" },
          body: "blobby",
        }),
      (q) => {
        q.responseType = "blob";
        return (q2) => q2.overrideMimeType("text/x-custom");
      },
    );
    check(
      "XHR responseType blob + overrideMimeType",
      r.response.size === 6 &&
        r.response.type === "text/x-custom" &&
        r.getResponseHeader("content-type") === "text/x-custom" &&
        (await r.response.text()) === "blobby",
    );
  }
  {
    const { req: r } = await xhr(
      () => Promise.resolve({ status: 200, headers: {}, body: '{"v":9}' }),
      (q) => {
        q.responseType = "json";
      },
    );
    check("XHR responseType json", r.response.v === 9);
    const bad = await xhr(
      () => Promise.resolve({ status: 200, headers: {}, body: "not json" }),
      (q) => {
        q.responseType = "json";
      },
    );
    check("XHR responseType json invalid -> null", bad.req.response === null);
  }
  {
    // XHR POST FormData + upload events
    handler = () => Promise.resolve({ status: 200, headers: {}, body: "ok" });
    const uploadEvents = [];
    const r = new XMLHttpRequest();
    for (const type of ["loadstart", "load", "loadend", "progress"])
      r.upload.addEventListener(type, () => uploadEvents.push(type));
    const done = new Promise((resolve) => r.addEventListener("loadend", resolve));
    r.open("POST", "https://example.test/xhr-form");
    const f = new FormData();
    f.append("a", "b");
    r.send(f);
    await done;
    check(
      "XHR FormData send + upload events (no fake progress)",
      latin1(calls.at(-1).body).includes('name="a"\r\n\r\nb\r\n') &&
        calls.at(-1).headers["content-type"].startsWith("multipart/form-data") &&
        JSON.stringify(uploadEvents) === JSON.stringify(["loadstart", "load", "loadend"]),
    );
  }
  {
    // XHR abort mid-flight
    handler = () => sleep(200).then(() => ({ status: 200, headers: {}, body: "late" }));
    const r = new XMLHttpRequest();
    const events = [];
    for (const type of ["abort", "load", "loadend", "error"])
      r.addEventListener(type, () => events.push(type));
    r.open("GET", "https://example.test/slow");
    r.send();
    await sleep(20);
    r.abort();
    check(
      "XHR abort event + loadend, readyState 0, no load",
      JSON.stringify(events) === JSON.stringify(["abort", "loadend"]) &&
        r.readyState === 0 &&
        r.status === 0,
    );
    await sleep(220);
    check(
      "XHR late transport result dropped after abort",
      r.status === 0 && events.length === 2,
    );
  }
  {
    const { req: r, events } = await xhr(
      () => sleep(200).then(() => ({ status: 200, headers: {}, body: "late" })),
      (q) => {
        q.timeout = 20;
      },
    );
    check(
      "XHR timeout event",
      events.some((e) => e.startsWith("timeout")) && r.status === 0 && r.readyState === 4,
    );
  }
  {
    const { req: r, events } = await xhr(() => Promise.reject(new Error("boom")));
    check(
      "XHR error event",
      events.some((e) => e.startsWith("error")) && r.status === 0 && r.readyState === 4,
    );
  }

  // ---- CLI transport (Sevyn.execAsync, no __sevynHttpRequest) --------
  // Mock CLI implementing the staged-file protocol in memory.
  const cliCalls = [];
  const staged = new Map();
  let cliResponse = Buffer.from("héllo", "utf8");
  let cliStatus = 200;
  const cliEnv = loadEnv(file, {
    Sevyn: {
      log() {},
      exec() {
        throw new Error("sync exec should not be used when execAsync exists");
      },
      execAsync(cmdline) {
        cliCalls.push(cmdline);
        const parts = cmdline.split(" ");
        const verb = parts[2];
        if (verb === "stage-append") {
          const prev = staged.get(parts[3]) || Buffer.alloc(0);
          staged.set(parts[3], Buffer.concat([prev, Buffer.from(parts[4], "base64")]));
          return Promise.resolve("0\nok bytes=" + staged.get(parts[3]).length + "\n");
        }
        if (verb === "stage-read" || verb === "stage-read-file") {
          let data;
          if (verb === "stage-read") data = staged.get(parts[3]) || Buffer.alloc(0);
          else {
            const path = decodeURIComponent(parts[3]);
            if (path !== "/tmp/x.jpg")
              return Promise.resolve(
                "1\nerror: net stage-read: cannot open " + path + "\n",
              );
            data = Buffer.from([0xff, 0xd8, 0x00, 0x01]);
          }
          const off = Number(parts[4]);
          const len = Number(parts[5]);
          const chunk = data.subarray(off, off + len);
          return Promise.resolve(
            "0\nbytes=" + data.length + "\n" + chunk.toString("base64") + "\n",
          );
        }
        if (verb === "stage-clear") {
          staged.delete(parts[3]);
          return Promise.resolve("0\nok\n");
        }
        if (verb === "fetch") {
          const outIdx = parts.indexOf("--out-stage");
          if (outIdx >= 0) staged.set(parts[outIdx + 1], cliResponse);
          return Promise.resolve(
            "0\n" +
              cliStatus +
              '\n{"content-type":"text/plain"}\nbytes=' +
              cliResponse.length +
              " path=/stage\n",
          );
        }
        return Promise.resolve("1\nerror: unknown verb\n");
      },
    },
  });
  const cliRes = await cliEnv.fetch("https://example.test/cli", {
    method: "POST",
    headers: { "x-a": "b c" },
    body: new Uint8Array([0x41, 0x80, 0xff, 0x20]),
  });
  check(
    "CLI fetch response text",
    (await cliRes.text()) === "héllo" && cliRes.status === 200,
  );
  check(
    "CLI small binary body percent-encoded byte-exact",
    cliCalls.some(
      (c) => c.includes("--data A%80%FF%20") && c.includes("--header x-a:b%20c"),
    ),
    cliCalls.join(" | "),
  );
  // NUL body stages byte-exact instead of rejecting/truncating.
  cliCalls.length = 0;
  const nulBody = new Uint8Array([1, 0, 2, 0, 255]);
  await cliEnv.fetch("https://example.test/cli", { method: "POST", body: nulBody });
  const nulFetch = cliCalls.find((c) => c.includes(" net fetch "));
  const nulStageId = /--data-stage (\S+)/.exec(nulFetch || "")?.[1];
  check(
    "CLI NUL body staged byte-exact",
    !!nulStageId &&
      cliCalls.some((c) => c.startsWith("sevyn net stage-append " + nulStageId + " ")),
    cliCalls.join(" | "),
  );
  // Large body (>64 KiB, with NULs) stages in chunks.
  const bigBody = new Uint8Array(200000);
  for (let i = 0; i < bigBody.length; i++) bigBody[i] = i % 251;
  let appended = 0;
  const origPush = cliCalls.push.bind(cliCalls);
  await cliEnv.fetch("https://example.test/cli", { method: "POST", body: bigBody });
  const appends = cliCalls.filter((c) => c.includes("stage-append"));
  check(
    "CLI over-64KiB body staged in chunks",
    appends.length >= 8,
    String(appends.length),
  );
  void appended;
  void origPush;
  // Large binary response reads back exact (NUL + invalid UTF-8).
  cliResponse = Buffer.alloc(150000);
  for (let i = 0; i < cliResponse.length; i++) cliResponse[i] = (i * 7) % 256;
  const bigRes = await cliEnv.fetch("https://example.test/big");
  const bigBytes = new Uint8Array(await bigRes.arrayBuffer());
  check(
    "CLI large binary response exact",
    bigBytes.length === 150000 && bigBytes.every((b, i) => b === (i * 7) % 256),
  );
  // FormData {uri} over the CLI file-read path.
  cliResponse = Buffer.from("ok");
  const cliForm = new cliEnv.FormData();
  cliForm.append("photo", {
    uri: "file:///tmp/x.jpg",
    name: "x.jpg",
    type: "image/jpeg",
  });
  await cliEnv.fetch("https://example.test/form", { method: "POST", body: cliForm });
  check(
    "CLI FormData {uri} reads file via stage-read-file",
    cliCalls.some((c) => c.startsWith("sevyn net stage-read-file ")),
    cliCalls.slice(-6).join(" | "),
  );
}

for (const file of ENV_FILES) await runSuite(file);
console.log(failures ? `\n${failures} failure(s)` : "\nall ok");
process.exit(failures ? 1 : 0);
