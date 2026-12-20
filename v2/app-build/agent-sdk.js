// @sevynos/agent — typed actions for the SevynOS agent (A2).
//
// An app declares the menu of actions the agent may call — the same
// functions its own buttons call — each labeled by risk. The signed
// manifest carries the same catalog (app-build validates the two
// agree at build time); at runtime this SDK re-checks the declared
// catalog against the system's catalog (`sevyn agent actions <app>`)
// and only then starts polling for invoke requests. A mismatch
// disables actions for the app: an app cannot advertise one menu in
// the Store and run another on device.
//
// Wire path (no host change needed — everything rides the existing
// Sevyn.execAsync bridge, whose cmdlines must start with "sevyn"):
//   sevyn agent actions <appId>          manifest-match check, once
//   sevyn agent poll <appId>             claim next request (JSON) or empty
//   sevyn agent result <id> <base64>     post {ok,result}|{ok:false,error}
// Base64 for the result because the exec bridge splits on whitespace
// with no quoting — JSON would not survive as one argument.
//
// Consent, risk floors, grants, and audit are the daemon's job
// (sevyn-aid); this SDK never decides whether an invoke may run. It
// only validates params again client-side (defense in depth — the
// daemon already validated against the manifest schema) and runs
// the handler. `secret`/`sensitive` param values are never logged.
export const AGENT_SDK_VERSION = 1;

const RISKS = ["routine", "sensitive", "destructive"];
const PARAM_TYPES = [
  "string",
  "number",
  "boolean",
  "enum",
  "file",
  "path",
  "user",
  "money",
  "secret",
];
const NAME_RE = /^[a-z][a-z0-9_]*$/;
const PARAM_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_RESULT_BYTES = 64 * 1024;
const DEFAULT_POLL_MS = 700;

// Typed error an action handler can throw: `throw new
// ActionError("not_signed_in", "Tokrah isn't signed in")`. The code
// is machine-readable, the message is shown to the user as-is.
export class ActionError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "ActionError";
    this.code = typeof code === "string" && code ? code : "action_failed";
  }
}

function bad(msg) {
  throw new TypeError("@sevynos/agent: " + msg);
}

function cleanOpts(type, opts) {
  const o = opts || {};
  if (typeof o !== "object" || Array.isArray(o)) bad(`param.${type} opts must be an object`);
  const out = { type };
  if (o.required !== undefined) out.required = !!o.required;
  if (o.describe !== undefined) {
    if (typeof o.describe !== "string") bad(`param.${type} describe must be a string`);
    out.describe = o.describe;
  }
  if (o.sensitive !== undefined) out.sensitive = !!o.sensitive;
  return out;
}

// Param builders. Each returns the plain schema object that lands in
// the manifest catalog (and that app-build validates identically).
export const param = {
  string(opts) {
    const o = opts || {};
    const out = cleanOpts("string", o);
    if (o.maxLength !== undefined) {
      if (!Number.isInteger(o.maxLength) || o.maxLength < 1)
        bad("param.string maxLength must be a positive integer");
      out.maxLength = o.maxLength;
    }
    if (o.pattern !== undefined) {
      if (typeof o.pattern !== "string") bad("param.string pattern must be a string");
      try {
        new RegExp(o.pattern);
      } catch (e) {
        bad("param.string pattern is not a valid regex: " + e.message);
      }
      out.pattern = o.pattern;
    }
    return out;
  },
  number(opts) {
    const o = opts || {};
    const out = cleanOpts("number", o);
    for (const k of ["min", "max"]) {
      if (o[k] !== undefined) {
        if (typeof o[k] !== "number" || !Number.isFinite(o[k]))
          bad(`param.number ${k} must be a finite number`);
        out[k] = o[k];
      }
    }
    if (out.min !== undefined && out.max !== undefined && out.min > out.max)
      bad("param.number min must be <= max");
    return out;
  },
  boolean(opts) {
    return cleanOpts("boolean", opts);
  },
  enum(values, opts) {
    if (!Array.isArray(values) || values.length === 0)
      bad("param.enum needs a non-empty values array");
    const seen = new Set();
    for (const v of values) {
      if (typeof v !== "string" || !v) bad("param.enum values must be non-empty strings");
      if (seen.has(v)) bad(`param.enum duplicate value '${v}'`);
      seen.add(v);
    }
    const out = cleanOpts("enum", opts);
    out.values = values.slice();
    return out;
  },
  file(opts) {
    const o = opts || {};
    const out = cleanOpts("file", o);
    if (o.accept !== undefined) {
      if (!Array.isArray(o.accept) || o.accept.some((a) => typeof a !== "string" || !a))
        bad("param.file accept must be an array of glob strings");
      out.accept = o.accept.slice();
    }
    return out;
  },
  path(opts) {
    return cleanOpts("path", opts);
  },
  user(opts) {
    return cleanOpts("user", opts);
  },
  money(opts) {
    const o = opts || {};
    const out = cleanOpts("money", o);
    if (o.currency !== undefined) {
      if (typeof o.currency !== "string" || !/^[A-Z]{3}$/.test(o.currency))
        bad("param.money currency must be a 3-letter code (e.g. USD)");
      out.currency = o.currency;
    }
    return out;
  },
  secret(opts) {
    const out = cleanOpts("secret", opts);
    out.sensitive = true; // secrets are redacted everywhere, always
    return out;
  },
};

// One declared action. `run(params, ctx)` is the same function the
// app's own UI calls; ctx is {invokedBy:"agent", consentId, signal}.
export function action(name, spec) {
  if (typeof name !== "string" || !NAME_RE.test(name))
    bad(`action name '${name}' must be snake_case`);
  if (name.startsWith("system_"))
    bad(`action name '${name}' is in the reserved system_ namespace`);
  const s = spec || {};
  if (typeof s.description !== "string" || !s.description.trim())
    bad(`action '${name}' needs a plain-English description`);
  const risk = s.risk === undefined ? "routine" : s.risk;
  if (!RISKS.includes(risk))
    bad(`action '${name}' risk must be one of ${RISKS.join("|")}`);
  if (typeof s.run !== "function") bad(`action '${name}' needs a run function`);
  const params = {};
  for (const [pname, pspec] of Object.entries(s.params || {})) {
    if (!PARAM_NAME_RE.test(pname)) bad(`action '${name}' param '${pname}' has a bad name`);
    if (!pspec || typeof pspec !== "object" || !PARAM_TYPES.includes(pspec.type))
      bad(`action '${name}' param '${pname}' must come from param.* builders`);
    params[pname] = { ...pspec };
  }
  if (s.undo !== undefined && (typeof s.undo !== "string" || !NAME_RE.test(s.undo)))
    bad(`action '${name}' undo must name another action`);
  return {
    name,
    description: s.description,
    risk,
    foreground: !!s.foreground,
    params,
    ...(s.undo !== undefined ? { undo: s.undo } : {}),
    run: s.run,
  };
}

// Serialize one action for the catalog: everything but `run`.
function serializeAction(a) {
  const out = {
    name: a.name,
    description: a.description,
    risk: a.risk,
    foreground: a.foreground,
    params: JSON.parse(JSON.stringify(a.params)),
  };
  if (a.undo !== undefined) out.undo = a.undo;
  return out;
}

// --- host bridge -------------------------------------------------------

function log(msg) {
  try {
    if (typeof Sevyn !== "undefined" && typeof Sevyn.log === "function") {
      Sevyn.log("[agent] " + msg);
      return;
    }
  } catch (e) {
    // fall through to console
  }
  if (typeof console !== "undefined" && console.warn) console.warn("[agent] " + msg);
}

// Run one sevyn CLI line; resolves stdout on exit 0, null on any
// failure. The host returns "<exit-code>\n<output>"; an "ERR ..."
// string has no newline and is a failure, never output.
function cli(args) {
  let p;
  try {
    if (typeof Sevyn === "undefined") return Promise.resolve(null);
    const run =
      typeof Sevyn.execAsync === "function" ? Sevyn.execAsync : Sevyn.exec;
    if (typeof run !== "function") return Promise.resolve(null);
    p = run("sevyn " + args);
  } catch (e) {
    return Promise.resolve(null);
  }
  return Promise.resolve(p).then(
    (raw) => {
      if (typeof raw !== "string") return null;
      const i = raw.indexOf("\n");
      if (i < 0) return null;
      if (raw.slice(0, i).trim() !== "0") return null;
      return raw.slice(i + 1);
    },
    () => null,
  );
}

// UTF-8 + base64 without Buffer/btoa (Hermes has neither reliably).
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
export function __base64Utf8(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let c = str.codePointAt(i);
    if (c > 0xffff) i++; // consumed a surrogate pair
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c < 0x10000)
      bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    else
      bytes.push(
        0xf0 | (c >> 18),
        0x80 | ((c >> 12) & 0x3f),
        0x80 | ((c >> 6) & 0x3f),
        0x80 | (c & 0x3f),
      );
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64[b0 >> 2];
    out += B64[((b0 & 0x3) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? B64[((b1 & 0xf) << 2) | (b2 >> 6)] : "=";
    out += i + 2 < bytes.length ? B64[b2 & 0x3f] : "=";
  }
  return out;
}

// --- param validation (client-side mirror of the daemon's) -------------

function paramError(name, message) {
  return new ActionError("invalid_params", `param '${name}': ${message}`);
}

export function __validateParams(actionSpec, params) {
  const given = params === undefined || params === null ? {} : params;
  if (typeof given !== "object" || Array.isArray(given))
    throw new ActionError("invalid_params", "params must be an object");
  const schema = actionSpec.params || {};
  for (const key of Object.keys(given)) {
    if (!(key in schema)) throw paramError(key, "unknown param");
  }
  const out = {};
  for (const [name, spec] of Object.entries(schema)) {
    const v = given[name];
    if (v === undefined || v === null) {
      if (spec.required) throw paramError(name, "is required");
      continue;
    }
    switch (spec.type) {
      case "string":
      case "secret": {
        if (typeof v !== "string") throw paramError(name, "must be a string");
        if (spec.maxLength !== undefined && v.length > spec.maxLength)
          throw paramError(name, `is longer than ${spec.maxLength} characters`);
        if (spec.pattern !== undefined && !new RegExp(spec.pattern).test(v))
          throw paramError(name, "does not match the required pattern");
        break;
      }
      case "file":
      case "path":
      case "user": {
        if (typeof v !== "string" || !v)
          throw paramError(name, "must be a non-empty string");
        break;
      }
      case "number": {
        if (typeof v !== "number" || !Number.isFinite(v))
          throw paramError(name, "must be a number");
        if (spec.min !== undefined && v < spec.min)
          throw paramError(name, `must be at least ${spec.min}`);
        if (spec.max !== undefined && v > spec.max)
          throw paramError(name, `must be at most ${spec.max}`);
        break;
      }
      case "boolean": {
        if (typeof v !== "boolean") throw paramError(name, "must be true or false");
        break;
      }
      case "enum": {
        if (!spec.values.includes(v))
          throw paramError(name, `must be one of ${spec.values.join(", ")}`);
        break;
      }
      case "money": {
        if (
          typeof v !== "object" ||
          Array.isArray(v) ||
          typeof v.amount !== "number" ||
          !Number.isFinite(v.amount) ||
          v.amount < 0 ||
          typeof v.currency !== "string" ||
          !/^[A-Z]{3}$/.test(v.currency)
        )
          throw paramError(name, "must be {amount, currency} with a 3-letter currency");
        if (spec.currency !== undefined && v.currency !== spec.currency)
          throw paramError(name, `must be in ${spec.currency}`);
        break;
      }
      default:
        throw paramError(name, `has unknown type '${spec.type}'`);
    }
    out[name] = v;
  }
  return out;
}

// --- registration + poll loop ------------------------------------------

let current = null; // {appId, catalog, handlers, state, generation, timer, enabled}

// The serialized catalog (minus run handlers), or null before
// declareActions. Exported for tests and host registration.
export function __catalog() {
  return current ? JSON.parse(JSON.stringify(current.catalog)) : null;
}

// Stop polling (app teardown / tests). Handlers stay declared.
export function __stop() {
  if (!current) return;
  current.generation += 1;
  current.enabled = false;
  if (current.timer !== null) {
    clearTimeout(current.timer);
    current.timer = null;
  }
}

// Extract the action list for appId from a `sevyn agent actions`
// reply. The daemon speaks data lines + a final OK line (the CLI
// strips "OK ", so the count line arrives bare):
//   ACTION <json>          one per action (or per app catalog)
//   actions=<n>
// A single JSON document ({actions:[...]}, {agent:{actions:[...]}},
// {apps:[{id,agent:{actions:[...]}}]}, [{name,risk},...]) is also
// accepted so the check does not depend on one framing.
function catalogActionsFromReply(text, appId) {
  const pick = (obj) => {
    if (!obj || typeof obj !== "object") return null;
    if (Array.isArray(obj.actions)) return obj.actions;
    if (obj.agent && Array.isArray(obj.agent.actions)) return obj.agent.actions;
    return null;
  };
  const fromDoc = (data) => {
    if (Array.isArray(data)) {
      if (data.length && data[0] && typeof data[0].name === "string")
        return data;
      const mine = data.find(
        (a) => a && (a.id === appId || a.appId === appId),
      );
      return pick(mine);
    }
    const direct = pick(data);
    if (direct) return direct;
    if (Array.isArray(data.apps)) {
      const mine = data.apps.find(
        (a) => a && (a.id === appId || a.appId === appId),
      );
      return pick(mine);
    }
    return null;
  };
  try {
    const whole = fromDoc(JSON.parse(text));
    if (whole) return whole;
  } catch (e) {
    // Not one JSON document — fall through to the line framing.
  }
  const entries = [];
  for (const line of String(text).split("\n")) {
    const t = line.trim();
    const json = t.startsWith("ACTION ") ? t.slice("ACTION ".length) : t;
    if (!json.startsWith("{")) continue; // skips the actions=<n> line
    let obj;
    try {
      obj = JSON.parse(json);
    } catch (e) {
      continue;
    }
    const nested = pick(obj);
    if (nested) {
      const owner = obj.id || obj.appId || obj.app;
      if (!owner || owner === appId) entries.push(...nested);
    } else if (typeof obj.name === "string") {
      const owner = obj.appId || obj.app || obj.id;
      if (!owner || owner === appId) entries.push(obj);
    }
  }
  return entries.length ? entries : null;
}

function errorResult(e) {
  if (e instanceof ActionError)
    return { ok: false, error: { code: e.code, message: e.message } };
  return {
    ok: false,
    error: {
      code: "action_failed",
      message: e && e.message ? String(e.message) : "the action failed",
    },
  };
}

async function handleRequest(req) {
  const id = req && typeof req.id === "string" ? req.id : "";
  let result;
  try {
    if (!ID_RE.test(id)) throw new ActionError("bad_request", "request has no valid id");
    if (req.action === "__state") {
      const state = current.state ? await current.state() : {};
      result = { ok: true, result: state === undefined ? null : state };
    } else {
      const spec = current.handlers.get(req.action);
      if (!spec)
        throw new ActionError("unknown_action", `no such action '${req.action}'`);
      const params = __validateParams(spec, req.params);
      const ctx = {
        invokedBy: "agent",
        consentId: typeof req.consentId === "string" ? req.consentId : null,
        signal:
          typeof AbortController === "function"
            ? new AbortController().signal
            : undefined,
      };
      const value = await spec.run(params, ctx);
      result = { ok: true, result: value === undefined ? null : value };
    }
    // Bounded + serializable, or it is an honest error — never a
    // result the daemon cannot read back.
    const json = JSON.stringify(result);
    if (json === undefined) throw new ActionError("bad_result", "result is not JSON");
    if (json.length > MAX_RESULT_BYTES)
      throw new ActionError("result_too_large", "result exceeds 64 KiB");
    return { id, json };
  } catch (e) {
    return { id, json: JSON.stringify(errorResult(e)) };
  }
}

function schedulePoll(reg, delayMs) {
  if (reg !== current || !reg.enabled) return;
  // setTimeout recursion, never setInterval: the host timer queue is
  // faithful to one-shot timers, and a slow poll must not stack.
  reg.timer = setTimeout(() => {
    reg.timer = null;
    void pollOnce(reg);
  }, delayMs);
}

async function pollOnce(reg) {
  if (reg !== current || !reg.enabled) return;
  const generation = reg.generation;
  const out = await cli(`agent poll ${reg.appId}`);
  if (reg !== current || !reg.enabled || reg.generation !== generation) return;
  const text = (out || "").trim();
  if (text) {
    let req = null;
    try {
      req = JSON.parse(text);
    } catch (e) {
      log("dropping unparseable invoke request");
    }
    if (req) {
      const { id, json } = await handleRequest(req);
      if (ID_RE.test(id)) {
        await cli(`agent result ${id} ${__base64Utf8(json)}`);
      } else {
        log("dropping invoke request with no valid id");
      }
    }
    if (reg !== current || !reg.enabled || reg.generation !== generation) return;
    schedulePoll(reg, 0); // drain a queued burst without the idle delay
    return;
  }
  schedulePoll(reg, reg.pollMs);
}

// Declare this app's agent actions. Runs at bundle load. Returns the
// serialized catalog. Polling starts only after the manifest-match
// check passes; on mismatch (or an unreachable catalog) actions stay
// disabled and the reason is logged — fail closed, never fake-live.
export function declareActions(opts) {
  const o = opts || {};
  if (typeof o.description !== "string" || !o.description.trim())
    bad("declareActions needs a plain-English description");
  if (o.state !== undefined && typeof o.state !== "function")
    bad("declareActions state must be a function");
  if (!Array.isArray(o.actions) || o.actions.length === 0)
    bad("declareActions needs at least one action");
  const handlers = new Map();
  for (const a of o.actions) {
    if (!a || typeof a.run !== "function" || !NAME_RE.test(a.name || ""))
      bad("declareActions actions must come from action()");
    if (handlers.has(a.name)) bad(`duplicate action '${a.name}'`);
    handlers.set(a.name, a);
  }
  for (const a of o.actions) {
    if (a.undo !== undefined && !handlers.has(a.undo))
      bad(`action '${a.name}' undo '${a.undo}' is not a declared action`);
  }
  const appId =
    o.appId ||
    (typeof Sevyn !== "undefined" && typeof Sevyn.appId === "string"
      ? Sevyn.appId
      : null);
  if (!appId || !ID_RE.test(appId))
    bad("declareActions cannot tell which app this is (no Sevyn.appId)");

  __stop();
  const reg = {
    appId,
    catalog: {
      sdk: AGENT_SDK_VERSION,
      appId,
      description: o.description,
      actions: o.actions.map(serializeAction),
    },
    handlers,
    state: o.state || null,
    generation: current ? current.generation + 1 : 1,
    timer: null,
    enabled: false,
    pollMs:
      Number.isInteger(o.pollMs) && o.pollMs >= 0 ? o.pollMs : DEFAULT_POLL_MS,
  };
  current = reg;

  // Manifest-match: the system's catalog (from the signed manifest,
  // via the daemon) must name the same actions at the same declared
  // risks. Effective risk may be floored higher daemon-side; the
  // declared risk is what must match.
  void cli(`agent actions ${appId}`).then((out) => {
    if (reg !== current) return;
    const theirs = out === null ? null : catalogActionsFromReply(out, appId);
    if (!theirs) {
      log(
        `actions disabled for ${appId}: could not read the system catalog ` +
          "(manifest-match check failed)",
      );
      return;
    }
    const mine = new Map(reg.catalog.actions.map((a) => [a.name, a.risk]));
    const seen = new Map();
    for (const a of theirs) {
      if (a && typeof a.name === "string") seen.set(a.name, a.risk);
    }
    const drift = [];
    for (const [name, risk] of mine) {
      if (!seen.has(name)) drift.push(`${name} missing from manifest`);
      else if (seen.get(name) !== risk)
        drift.push(`${name} risk ${risk} != manifest ${seen.get(name)}`);
    }
    for (const name of seen.keys()) {
      if (!mine.has(name)) drift.push(`${name} in manifest but not declared`);
    }
    if (drift.length) {
      log(`actions disabled for ${appId}: catalog mismatch — ${drift.join("; ")}`);
      return;
    }
    reg.enabled = true;
    schedulePoll(reg, 0);
  });

  return __catalog();
}

export default {
  AGENT_SDK_VERSION,
  ActionError,
  param,
  action,
  declareActions,
  __catalog,
  __stop,
};
