// SevynOS Music/Radio — cast picker pure library.
//
// The picker (cast-picker.tsx) talks to castd through the `sevyn
// cast` CLI contract (v2/cast): list/play/pause/resume/stop/
// volume/mute/seek, one JSON line back. Everything parseable or
// decidable without a daemon lives here so it is unit-tested in
// v2/apps/test/cast-lib-test.mjs: command building (including
// multi-target groups and per-target volume), reply parsing
// (sessions[] group state), and the honest capability note per
// target. The daemon enforces the same rules; the UI shows them
// before the tap, not after.
//
// The same picker serves Music (currentSource = track path) and
// Radio (currentSource = station stream URL).

export type CastKind = "airplay" | "chromecast" | "dlna";

export interface CastTarget {
  id: string;
  name: string;
  kind: CastKind;
  host: string;
  port: number;
  protocols: string[];
  txt: Record<string, string | boolean>;
}

export interface CastingState {
  targetId: string;
  name: string;
  kind: CastKind;
  source: string;
}

export interface CastSession extends CastingState {
  state: string; // connecting|playing|paused|reconnecting|error
  volume: number;
  mode: string | null;
  error: string | null;
}

export type CastReply =
  | { ok: true; targets: CastTarget[] }
  | {
      ok: true;
      pinRequired: boolean;
      paired: string | null;
      name: string;
      stored: boolean;
    }
  | {
      ok: true;
      casting: CastingState | null;
      sessions: CastSession[];
      targetCount: number;
    }
  | { ok: false; error: string; code: string };

// Same quoting rule as music-lib's quoteArg: the sevyn CLI splits
// on whitespace, so values with spaces ride in double quotes.
export function quoteCastArg(value: string): string {
  return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

export function castListCommand(): string {
  return "sevyn cast list";
}

export function castRefreshCommand(): string {
  return "sevyn cast refresh";
}

export function castStatusCommand(): string {
  return "sevyn cast status";
}

// source: local path (track) or http(s) URL (radio stream). Null
// means "whatever audiod is playing" — castd resolves it. Multiple
// target ids cast as a synchronized group.
export function castPlayCommand(
  targetIds: string | string[],
  source: string | null,
): string {
  const ids = Array.isArray(targetIds) ? targetIds.join(",") : targetIds;
  const base = "sevyn cast play " + quoteCastArg(ids);
  return source === null || source === "" ? base : base + " " + quoteCastArg(source);
}

export function castPauseCommand(targetId?: string): string {
  return targetId ? "sevyn cast pause " + quoteCastArg(targetId) : "sevyn cast pause";
}

export function castResumeCommand(targetId?: string): string {
  return targetId ? "sevyn cast resume " + quoteCastArg(targetId) : "sevyn cast resume";
}

export function castStopCommand(targetId?: string): string {
  return targetId ? "sevyn cast stop " + quoteCastArg(targetId) : "sevyn cast stop";
}

export function castVolumeCommand(percent: number, targetId?: string): string {
  const level = Math.max(0, Math.min(100, Math.round(percent)));
  return targetId
    ? "sevyn cast volume " + quoteCastArg(targetId) + " " + String(level)
    : "sevyn cast volume " + String(level);
}

export function castMuteCommand(muted: boolean, targetId?: string): string {
  const base = "sevyn cast mute ";
  return targetId
    ? base + quoteCastArg(targetId) + (muted ? " on" : " off")
    : base + (muted ? "on" : "off");
}

export function castSeekCommand(seconds: number): string {
  return "sevyn cast seek " + String(Math.max(0, Math.round(seconds)));
}

export function castPairCommand(targetId: string, pin?: string): string {
  const base = "sevyn cast pair " + quoteCastArg(targetId);
  return pin ? base + " " + quoteCastArg(pin) : base;
}

// Parse one castd JSON reply line. Never throws: a daemon that is
// down, an old sevyn without `cast`, or garbage on the wire all
// become an honest {ok:false} the picker can show verbatim.
export function parseCastReply(out: string): CastReply {
  const line = out.trim().split("\n").filter(Boolean).pop() ?? "";
  if (line === "") {
    return {
      ok: false,
      error: "Cast service did not answer. Is castd running?",
      code: "unreachable",
    };
  }
  // The sevyn CLI reports a down daemon on stderr as plain text
  // ("error: cannot reach the cast daemon"), which the exec bridge
  // merges into the output. That is an unreachable daemon, not an
  // unreadable reply — surface it as such (GF65 2026-12-16: castd
  // was missing from the genesis image and the picker showed the
  // double-wrapped protocol error).
  if (/^error: (cannot reach|cannot talk to|no reply from) the cast daemon/.test(line)) {
    return {
      ok: false,
      error: "Cast service isn't running. Restart SevynOS and try again.",
      code: "unreachable",
    };
  }
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error("not an object");
    }
    const reply = parsed as Record<string, unknown>;
    if (reply.ok === false) {
      return {
        ok: false,
        error:
          typeof reply.error === "string"
            ? reply.error
            : "Cast service refused the request.",
        code: typeof reply.code === "string" ? reply.code : "internal",
      };
    }
    if (reply.ok !== true) throw new Error("missing ok");
    if (Array.isArray(reply.targets)) {
      return { ok: true, targets: reply.targets as CastTarget[] };
    }
    if (typeof reply.pinRequired === "boolean" || "paired" in reply) {
      return {
        ok: true,
        pinRequired: reply.pinRequired === true,
        paired: typeof reply.paired === "string" ? reply.paired : null,
        name: typeof reply.name === "string" ? reply.name : "",
        stored: reply.stored === true,
      };
    }
    return {
      ok: true,
      casting: (reply.casting as CastingState | null) ?? null,
      sessions: Array.isArray(reply.sessions) ? (reply.sessions as CastSession[]) : [],
      targetCount: typeof reply.targetCount === "number" ? reply.targetCount : 0,
    };
  } catch {
    return {
      ok: false,
      error: "Cast service sent an unreadable reply: " + line.slice(0, 120),
      code: "protocol",
    };
  }
}

export function kindLabel(kind: CastKind): string {
  if (kind === "airplay") return "AirPlay";
  if (kind === "chromecast") return "Chromecast";
  return "DLNA";
}

function isHomePodClass(target: CastTarget): boolean {
  const model = String(target.txt.model ?? target.txt.am ?? "");
  return /homepod|audioaccessory/i.test(model);
}

function featuresOf(target: CastTarget): bigint {
  const raw = String(target.txt.features ?? target.txt.sf ?? target.txt.ft ?? "");
  if (raw === "") return BigInt(0);
  try {
    const parts = raw.split(",").map((s) => BigInt(s.trim()));
    return parts.length === 1 ? parts[0] : parts[0] | (parts[1] << BigInt(32));
  } catch {
    return BigInt(0);
  }
}

// What the picker says under a target before the user taps.
// Mirrors castd's routing (v2/cast/airplay.mjs capability()):
// AirPlay 2 (transient or PIN pairing, buffered where offered),
// RAOP for legacy receivers (et=0/1), FairPlay-only refused.
export function capabilityNote(target: CastTarget): string {
  if (target.kind === "dlna") return "DLNA renderer";
  if (target.kind === "chromecast") return "Chromecast";
  const features = featuresOf(target);
  const transient = (features & (BigInt(1) << BigInt(48))) !== BigInt(0);
  const buffered = (features & (BigInt(1) << BigInt(40))) !== BigInt(0);
  if (target.protocols.includes("airplay")) {
    if (isHomePodClass(target)) {
      return buffered
        ? "HomePod · AirPlay 2 buffered, multi-room ready"
        : "HomePod · AirPlay 2";
    }
    if (transient) return "AirPlay 2 · no PIN needed";
    if ((features & (BigInt(1) << BigInt(46))) !== BigInt(0))
      return "AirPlay 2 · PIN pairing";
    return "AirPlay";
  }
  const et = String(target.txt.et ?? "");
  const types = et === "" ? [] : et.split(",").map((s) => s.trim());
  if (types.includes("0") || types.includes("1")) {
    return "AirPlay (legacy RAOP)";
  }
  return "AirPlay — FairPlay-only receiver, not supported";
}

export function isCastable(target: CastTarget): boolean {
  if (target.kind === "dlna" || target.kind === "chromecast") return true;
  if (target.protocols.includes("airplay")) return true;
  const et = String(target.txt.et ?? "");
  const types = et === "" ? [] : et.split(",").map((s) => s.trim());
  return types.includes("0") || types.includes("1");
}

// Group selection helpers for the picker: toggle a target in the
// pending group; the group casts together on "Cast to group".
export function toggleGroupSelection(selected: string[], targetId: string): string[] {
  return selected.includes(targetId)
    ? selected.filter((id) => id !== targetId)
    : [...selected, targetId];
}

// A PIN-pairing receiver (Apple TV class): AirPlay 2 with
// HomeKit pairing (bit 46) but no transient pairing (bit 48).
// The picker offers Pair for these; castd asks the receiver to
// show a code (/pair-pin-start) and replies pinRequired.
export function needsPinPairing(target: CastTarget): boolean {
  if (target.kind !== "airplay" || !target.protocols.includes("airplay")) {
    return false;
  }
  const features = featuresOf(target);
  const transient = (features & (BigInt(1) << BigInt(48))) !== BigInt(0);
  const homeKit = (features & (BigInt(1) << BigInt(46))) !== BigInt(0);
  return homeKit && !transient;
}

// True when a cast/pair failure means "collect a PIN first":
// castd's pin-required code, or the session error text that
// rides inside a PLAY reply's sessions[].
export function isPinRequiredError(code: string, error: string): boolean {
  return code === "pin-required" || /needs PIN pairing|PIN pairing/i.test(error);
}

// Receivers show a 4-digit code (some show XXX-XX-XXX); accept
// digits with spaces/dashes, return the bare digits or null.
export function normalizePin(raw: string): string | null {
  const digits = raw.replace(/[\s-]/g, "");
  return /^\d{4,8}$/.test(digits) ? digits : null;
}
